function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractOtpCodes(subject, text, html) {
  const combined = [
    subject || '',
    text || '',
    Array.isArray(html) ? html.map(stripHtml).join(' ') : stripHtml(html)
  ]
    .join('\n')
    .slice(0, 12000);

  const candidates = new Set();

  // Codes appearing near verification keywords
  const keywordRegex =
    /(?:code|otp|pin|passcode|verification|verify|confirm|token|security|auth(?:entication)?|login)[^\n\d]{0,35}\b(\d{4,8})\b/gi;
  let match;
  while ((match = keywordRegex.exec(combined)) !== null) {
    candidates.add(match[1]);
  }

  // Codes followed by verification keywords (e.g., "123456 is your verification code")
  const reverseRegex =
    /\b(\d{4,8})\b[^\n\d]{0,35}(?:is your|verification|verify|code|otp|passcode|pin)/gi;
  while ((match = reverseRegex.exec(combined)) !== null) {
    candidates.add(match[1]);
  }

  // Standalone 6-digit codes on their own line
  const standaloneRegex = /(?:^|\n)\s*(\d{6})\s*(?:\n|$)/g;
  while ((match = standaloneRegex.exec(combined)) !== null) {
    candidates.add(match[1]);
  }

  return Array.from(candidates).slice(0, 5);
}
