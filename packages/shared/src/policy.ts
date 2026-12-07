/**
 * Proba's hard policy line: no step may ever reward a rating, a review or a public install.
 * Google Play prohibits manipulating ratings, reviews or installs, including incentivised feedback,
 * so closed-test feedback goes privately to the builder and never to a public store or review site.
 * Installing from a closed-test opt-in link is allowed; installing from a public listing is not.
 */
export interface PolicyViolation {
  field: string;
  term: string;
  message: string;
}

const STORE = String.raw`(?:google\s+play|play\s*store|app\s*store|apple\s+store|store\s+listing|public\s+listing|production\s+listing)`;

const RULES: Array<{ re: RegExp; term: string }> = [
  { re: /\b(leave|write|post|give|submit|drop|add)\s+(us\s+|me\s+)?(an?\s+)?(honest\s+|positive\s+|good\s+|great\s+|\d\s*-?\s*star\s+|five[- ]star\s+)?(review|rating)s?\b/i, term: "review or rating" },
  { re: /\brate\s+(us|the\s+app|our\s+app|this\s+app|the\s+game|our\s+game)\b/i, term: "rating" },
  { re: /\b(\d|one|two|three|four|five)\s*-?\s*stars?\b/i, term: "star rating" },
  { re: new RegExp(String.raw`\b${STORE}\s+(review|rating|comment)s?\b`, "i"), term: "public store review" },
  { re: new RegExp(String.raw`\b(review|rate|comment\s+on)\s+(us|it|the\s+app|our\s+app)\s+(on|in)\s+(the\s+)?${STORE}`, "i"), term: "public store review" },
  { re: new RegExp(String.raw`\b(install|download)\b[^.\n]{0,40}\b(from|on|via|in)\s+(the\s+)?${STORE}`, "i"), term: "public install" },
  { re: /\b(boost|increase|raise)\s+(our\s+|the\s+)?(installs?|downloads?|install\s+count|ranking)\b/i, term: "public install" },
  { re: /\b(upvote|thumbs[- ]up|like\s+(our|the)\s+(app|page|listing|post))\b/i, term: "public endorsement" },
  { re: /\b(trustpilot|g2\.com|capterra|product\s*hunt)\b/i, term: "public review site" },
];

/** Phrases that make an install legitimate: the closed-test opt-in route, never the public listing. */
const CLOSED_TEST = /\b(closed[- ]test(ing)?|opt[- ]in\s+link|testing\s+link|internal\s+test(ing)?|testflight|test\s+track)\b/i;

export function checkStepPolicy(fields: Record<string, string | undefined | null>): PolicyViolation[] {
  const out: PolicyViolation[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue;
    for (const { re, term } of RULES) {
      if (!re.test(value)) continue;
      if (term === "public install" && CLOSED_TEST.test(value) && !/\b(public|production)\s+listing\b/i.test(value)) continue;
      out.push({ field, term, message: `This step is not allowed on Proba: no step may reward a ${term}.` });
    }
  }
  return out;
}
