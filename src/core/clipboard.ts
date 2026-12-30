import { IN_TAURI } from './env'

/**
 * Copy plain text. Inside Tauri the clipboard-manager plugin is used because
 * it also works in Android WebViews where `navigator.clipboard` can be denied;
 * the browser preview keeps the standard Web API.
 */
export async function copyText(text: string): Promise<void> {
  if (IN_TAURI) {
    const { writeText } = await import('@tauri-apps/plugin-clipboard-manager')
    await writeText(text)
    return
  }
  await navigator.clipboard.writeText(text)
}
