/**
 * Proba's hard policy line: no step may ever reward a rating, a review, a follow or a public install.
 * Google Play prohibits manipulating ratings, reviews or installs, including incentivised feedback,
 * so closed-test feedback goes privately to the builder and never to a public store or review site.
 * Installing from a closed-test opt-in link is allowed; installing from a public listing is not.
 * The same line covers paid follows, likes, stars and reposts, and a step may never ask a tester for a password, a seed
 * phrase, a private key, a card number or an identity document.
 */
export interface PolicyViolation {
  field: string;
  term: string;
  message: string;
}

/** What a reader sees: marks that show nothing could hide a word from the rules, as in "ra\u200bting". */
export const plainText = (s: string): string => s.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

const STORE = String.raw`(?:google\s+play|play\s*store|app\s*store|apple\s+store|store\s+listing|public\s+listing|production\s+listing)`;

const RULES: Array<{ re: RegExp; term: string }> = [
  { re: /\b(leaves?|left|writes?|wrote|post(?:s|ed)?|gives?|gave|submit(?:s|ted)?|drop(?:s|ped)?|add(?:s|ed)?)\s+(us\s+|me\s+)?(an?\s+)?(honest\s+|positive\s+|good\s+|great\s+|\d\s*-?\s*star\s+|five[- ]star\s+)?(review|rating)s?\b/i, term: "review or rating" },
  { re: /\brated?\s+(us|the\s+app|our\s+app|this\s+app|the\s+game|our\s+game)\b/i, term: "rating" },
  { re: /\b(\d|one|two|three|four|five)\s*-?\s*stars?\b/i, term: "star rating" },
  { re: new RegExp(String.raw`\b${STORE}\s+(review|rating|comment)s?\b`, "i"), term: "public store review" },
  { re: new RegExp(String.raw`\b(review|rate|comment\s+on)\s+(us|it|the\s+app|our\s+app)\s+(on|in)\s+(the\s+)?${STORE}`, "i"), term: "public store review" },
  { re: new RegExp(String.raw`\b(install|download)\b[^.\n]{0,40}\b(from|on|via|in)\s+(the\s+)?${STORE}`, "i"), term: "public install" },
  { re: /\b(boost|increase|raise)\s+(our\s+|the\s+)?(installs?|downloads?|install\s+count|ranking)\b/i, term: "public install" },
  { re: /\b(upvote|thumbs[- ]up|like\s+(our|the)\s+(app|page|listing|post))\b/i, term: "public endorsement" },
  { re: /\bfollow(?:s|ed)?\s+(us|me|our\s+(page|account|channel|profile|socials?)|@\w+|the\s+(account|channel|page)\s+on)\b/i, term: "public follow" },
  { re: /\b(subscribed?\s+to\s+(our|my|the)\s+(channel|page|youtube|newsletter)|retweet(?:s|ed)?|repost(?:s|ed)?\s+(our|the|this)|star(?:s|red)?\s+(our|the)\s+(repo|repository|project|github))\b/i, term: "public endorsement" },
  { re: /\bliked?\s+(us\s+on|our\s+(tweet|video|channel|repo)|the\s+(tweet|video))\b/i, term: "public endorsement" },
  { re: /\b(trustpilot|g2\.com|capterra|product\s*hunt)\b/i, term: "public review site" },
];

/** What a builder may never collect from a tester, whoever asks and whatever for. */
const SECRET = String.raw`(?:pass\s?words?|pass\s?codes?|pin\s+codes?|(?:seed|recovery|mnemonic|secret|backup)\s*(?:phrases?|words?)|private\s+keys?|secret\s+keys?|2fa\s+codes?|one[- ]time\s+passwords?|otp\s+codes?|(?:credit|debit|bank)\s*cards?(?:\s+(?:numbers?|details))?|card\s+numbers?|cvv|cvc|(?:passports?|driver'?s?\s+licen[cs]es?|(?:national\s+)?id(?:entity)?\s+cards?|identity\s+documents?|social\s+security)(?:\s+(?:numbers?|photos?|scans?))?)`;
/** "The password reset screen" is a part of an app, not a password. */
const PART_OF_AN_APP = String.raw`(?!\s+(?:reset|field|screen|page|form|box|manager|change|strength|rules?|error|prompt|step|button|input|setup|toggle|hint|login|flow)\b)`;
const HAND_OVER = String.raw`(?:send|share|give|tell|show|submit|upload|attach|include|paste|provide|record|photograph|screenshot|write\s+down|report)`;
const FILLER = String.raw`(?:(?:us|me|your|the|a|an|its|my|full|own|wallet'?s?|account'?s?|app'?s?|login|in|with|of|to|and|photo|picture|copy|screenshot|scan|proba)\s+){0,6}`;
/** In instructions a password may be typed into the app; what is refused is handing one over. */
const HANDED_OVER = new RegExp(String.raw`\b${HAND_OVER}\s+${FILLER}${SECRET}\b${PART_OF_AN_APP}`, "i");
const NAMED = new RegExp(String.raw`\b${SECRET}\b${PART_OF_AN_APP}`, "i");
/** "Do not show your password" is the opposite of asking for it. */
const WARNING = /\b(?:do\s+not|don'?t|never|without|hide|cover|blur)\b[^.\n]*$/i;

/** Phrases that make an install legitimate: the closed-test opt-in route, never the public listing. */
const CLOSED_TEST = /\b(closed[- ]test(ing)?|opt[- ]in\s+link|testing\s+link|internal\s+test(ing)?|testflight|test\s+track)\b/i;

const EVENT_WORDS = /(?:^|[_.-])(ratings?|rated?|reviews?|reviewed|stars?|starred|upvoted?|retweet(?:ed)?|repost(?:ed)?|follow(?:ed)?|subscribed?)(?=$|[_.-])/;

/** The same line for the name of what an app confirms, such as "left_a_review": a name has no sentence to read. */
export function checkEventPolicy(field: string, event: string): PolicyViolation[] {
  const word = EVENT_WORDS.exec(event.toLowerCase())?.[1];
  if (!word) return [];
  return [{ field, term: word, message: `This step is not allowed on Proba: no step may reward a rating, a review or a follow. If your event is something else, name it without "${word}".` }];
}

export function checkStepPolicy(fields: Record<string, string | undefined | null>): PolicyViolation[] {
  const out: PolicyViolation[] = [];
  for (const [field, raw] of Object.entries(fields)) {
    if (!raw) continue;
    const value = plainText(raw);
    for (const { re, term } of RULES) {
      if (!re.test(value)) continue;
      if (term === "public install" && CLOSED_TEST.test(value) && !/\b(public|production)\s+listing\b/i.test(value)) continue;
      out.push({ field, term, message: `This step is not allowed on Proba: no step may reward a ${term}.` });
    }
    const asked = asksFor(field, value);
    if (asked) out.push({ field, term: "personal secret", message: `Proba never lets a step ask testers for "${asked}": no passwords, seed phrases, private keys, card numbers or identity documents.` });
  }
  return out;
}

/** The secret a field asks a tester to hand over, or null. A proof's label names what is handed in, so naming one is asking. */
function asksFor(field: string, value: string): string | null {
  const isProof = /(^|\.)label$/.test(field);
  for (const sentence of value.split(/(?<=[.!?\n])\s*/)) {
    const m = (isProof ? NAMED : HANDED_OVER).exec(sentence);
    if (!m || WARNING.test(sentence.slice(0, m.index))) continue;
    return new RegExp(SECRET, "i").exec(m[0])![0];
  }
  return null;
}
