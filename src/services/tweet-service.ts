import type { Tweet } from '@/types'
import { TWEET_URL_REGEX, THRESHOLDS, TIMEOUTS } from '@/core/constants'
import { Storage } from '@/core/storage'

/** Child elements of a tweet article that are read on every crawl tick. */
interface CachedTweetElements {
  tweetElement?: Element | null
  textElement?: Element | null
  replyButton?: Element | null
  retweetButton?: Element | null
  likeButton?: Element | null
}

/** Caches tweet links while refreshing content and engagement elements. */
class TweetElementCache {
  private static cache = new WeakMap<Element, CachedTweetElements>()

  static getElements(articleElement: Element): CachedTweetElements {
    let cached = this.cache.get(articleElement)

    if (!cached) {
      cached = {
        tweetElement: articleElement.querySelector(
          'a[role="link"]:has(time[datetime])'
        ),
      }
      if (cached.tweetElement) {
        this.cache.set(articleElement, cached)
      }
    }

    cached.textElement = articleElement.querySelector(
      'div[lang][dir][data-testid="tweetText"]'
    )
    cached.replyButton = articleElement.querySelector(
      'button[role="button"][data-testid="reply"]'
    )
    cached.retweetButton = articleElement.querySelector(
      'button[role="button"][data-testid="retweet"]'
    )
    cached.likeButton = articleElement.querySelector(
      'button[role="button"][data-testid="like"]'
    )
    return cached
  }

  static clearCache(): void {
    this.cache = new WeakMap<Element, CachedTweetElements>()
  }
}

const COUNT_SUFFIX_MULTIPLIERS: Record<string, number> = {
  K: 1000,
  k: 1000,
  M: 1_000_000,
  m: 1_000_000,
  万: 10_000,
}

/**
 * Reads the first number in an aria-label as an integer digit string.
 * A `K`/`M`/`万` suffix directly after the digits is expanded (`1.2K` is
 * `"1200"`); otherwise `.` and `,` are grouping separators (`1,234` is
 * `"1234"`). Returns `"0"` when the label has no number.
 */
function parseCount(label: string | null | undefined): string {
  const match = /(\d[\d.,]*)([KkMm万])?/.exec(label ?? '')
  if (!match) return '0'

  const [, digits, suffix] = match
  if (suffix) {
    const value = Number.parseFloat(digits.replace(',', '.'))
    return String(Math.round(value * COUNT_SUFFIX_MULTIPLIERS[suffix]))
  }
  return digits.replaceAll(/[.,]/g, '')
}

/**
 * Scrapes tweets from the DOM, filters them by engagement, and persists them
 * for export.
 */
export const TweetService = {
  /**
   * Extracts the tweets currently rendered on the page.
   *
   * Articles that have not rendered a tweet link yet, and articles whose link
   * does not match `TWEET_URL_REGEX`, are skipped.
   * Engagement counts are the first number in the button's aria-label, with
   * separators removed and `K`/`M`/`万` suffixes expanded, or `"0"`.
   *
   * @returns The tweets (empty if no article has a matching link).
   */
  getTweets(): Tweet[] {
    const tweetArticleElements = document.querySelectorAll(
      'article[data-testid="tweet"]'
    )

    const tweets: Tweet[] = []

    for (const element of tweetArticleElements) {
      const cachedElements = TweetElementCache.getElements(element)

      if (!cachedElements.tweetElement) continue

      const tweetUrl = (cachedElements.tweetElement as HTMLAnchorElement).href
      const tweetUrlMatch = TWEET_URL_REGEX.exec(tweetUrl)
      if (!tweetUrlMatch) continue

      const screenName = tweetUrlMatch[1]
      const tweetId = tweetUrlMatch[2]

      const tweetHtml = cachedElements.textElement
        ? // eslint-disable-next-line unicorn/prefer-dom-node-html-methods -- getHTML() unsupported in jsdom and older userscript browsers
          cachedElements.textElement.innerHTML
        : null
      const tweetText = cachedElements.textElement
        ? cachedElements.textElement.textContent
        : null
      // eslint-disable-next-line unicorn/prefer-dom-node-html-methods -- getHTML() unsupported in jsdom and older userscript browsers
      const elementHtml = (element as HTMLElement).innerHTML

      const replyCount = parseCount(
        cachedElements.replyButton?.getAttribute('aria-label')
      )
      const retweetCount = parseCount(
        cachedElements.retweetButton?.getAttribute('aria-label')
      )
      const likeCount = parseCount(
        cachedElements.likeButton?.getAttribute('aria-label')
      )

      const tweet: Tweet = {
        url: tweetUrl,
        tweetText,
        tweetHtml,
        elementHtml,
        screenName,
        tweetId,
        replyCount,
        retweetCount,
        likeCount,
      }
      tweets.push(tweet)
    }

    return tweets
  },

  /** Saves tweets to storage, replacing any saved tweet with the same ID. */
  saveTweets(tweets: Tweet[]): void {
    const savedTweetsMap = Storage.getSavedTweetsMap()

    for (const newTweet of tweets) {
      savedTweetsMap.set(newTweet.tweetId, newTweet)
    }

    // Sort by tweet ID so the stored order is stable
    const sortedTweets = savedTweetsMap
      .values()
      .toArray()
      .toSorted((a, b) => a.tweetId.localeCompare(b.tweetId))
    Storage.setSavedTweets(sortedTweets)
  },

  /** Whether the saved tweets exceed `THRESHOLDS.SAVED_TWEETS_LIMIT`. */
  isNeedDownload(): boolean {
    const tweets = Storage.getSavedTweets()
    return tweets.length > THRESHOLDS.SAVED_TWEETS_LIMIT
  },

  /**
   * Downloads the saved tweets as a JSON file with `GM_download` and removes
   * the downloaded tweets from storage only after Tampermonkey reports the
   * download as completed. Tweets saved while the download was in flight are
   * kept. Storage is left untouched when the download fails or does not finish
   * within `TIMEOUTS.DOWNLOAD_TIMEOUT`.
   *
   * @returns `true` if the download completed, otherwise `false`.
   */
  async downloadTweets(): Promise<boolean> {
    const tweets = Storage.getSavedTweets()

    console.log(`downloadTweets: download ${tweets.length} tweets`)
    const data = JSON.stringify({
      type: 'tweets',
      data: tweets,
    })
    const blob = new Blob([data], { type: 'application/json' })
    const timestamp = new Date().toISOString().replaceAll(':', '-')
    const name = `tweets-${timestamp}.json`

    const succeeded = await new Promise<boolean>((resolve) => {
      let settled = false
      const pending: {
        handle?: { abort: () => void }
        timer?: ReturnType<typeof setTimeout>
      } = {}
      const settle = (ok: boolean, reason?: string): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(pending.timer)
        if (!ok) {
          console.error(`downloadTweets: download failed: ${reason}`)
          pending.handle?.abort()
        }
        resolve(ok)
      }
      pending.timer = setTimeout(() => {
        settle(false, 'timeout')
      }, TIMEOUTS.DOWNLOAD_TIMEOUT)

      try {
        pending.handle = GM_download({
          url: blob,
          name,
          onload: () => {
            settle(true)
          },
          onerror: (download) => {
            settle(false, `${download.error} ${download.details ?? ''}`.trim())
          },
          ontimeout: () => {
            settle(false, 'timeout')
          },
        })
      } catch (error: unknown) {
        settle(false, error instanceof Error ? error.message : String(error))
      }
    })

    if (!succeeded) {
      console.error(
        `downloadTweets: kept ${Storage.getSavedTweets().length} saved tweets`
      )
      return false
    }

    const downloadedIds = new Set(tweets.map((tweet) => tweet.tweetId))
    const remaining = Storage.getSavedTweets().filter(
      (tweet) => !downloadedIds.has(tweet.tweetId)
    )
    Storage.setSavedTweets(remaining)
    console.log(
      `downloadTweets: downloaded ${tweets.length} tweets, kept ${remaining.length}`
    )

    return true
  },

  /**
   * Keeps the tweets whose retweet and reply counts both reach
   * `THRESHOLDS.RETWEET_COUNT` and `THRESHOLDS.REPLY_COUNT`.
   */
  getTargetTweets(tweets: Tweet[]): Tweet[] {
    return tweets.filter(
      (tweet) =>
        Number(tweet.retweetCount) >= THRESHOLDS.RETWEET_COUNT &&
        Number(tweet.replyCount) >= THRESHOLDS.REPLY_COUNT
    )
  },
}

export { TweetElementCache }
