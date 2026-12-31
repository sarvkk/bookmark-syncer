export const MAX_TABS = 200;
export const MAX_TAB_BYTES = 256 * 1024;
export const MAX_TITLE = 512;

export function safeTabUrl(value: string): boolean {
  if (value.length > 4096 || !/^https?:\/\/[^/?#\\\s]/i.test(value) ||
      /[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !value.split("/")[2]?.includes("@");
  } catch {
    return false;
  }
}
