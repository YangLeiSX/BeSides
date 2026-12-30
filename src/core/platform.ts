/** True inside the Android webview. Used to hide desktop-only affordances
 *  (STDIO MCP servers cannot spawn local processes on Android). */
export const IS_ANDROID = typeof navigator !== 'undefined' && /\bAndroid\b/i.test(navigator.userAgent)
