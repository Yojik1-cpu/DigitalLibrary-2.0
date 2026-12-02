function decodeXmlText(value: string): string {
  const fromCode = (code: number) =>
    Number.isInteger(code) && code >= 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : "";
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      fromCode(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, digits: string) =>
      fromCode(Number.parseInt(digits, 10)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

export function plainTextFromXhtml(xhtml: string): string {
  const withoutActive = xhtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  const withoutTags = withoutActive.replace(/<[^>]+>/g, " ");
  return decodeXmlText(withoutTags).normalize("NFC").replace(/\s+/g, " ").trim();
}
