import type { Article } from "./types.js";

/**
 * BM25 search over wiki articles.
 * Better than TF-IDF for short documents (200-800 word articles).
 */

const K1 = 1.2;
const B = 0.75;

interface BM25Index {
  documents: Array<{ path: string; terms: Map<string, number>; length: number }>;
  df: Map<string, number>; // document frequency per term
  avgLength: number;
  totalDocs: number;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2);
}

function termFrequency(tokens: string[]): Map<string, number> {
  const freq = new Map<string, number>();
  for (const token of tokens) {
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }
  return freq;
}

/**
 * Build a BM25 index from a collection of articles.
 */
export function buildIndex(articles: Article[]): BM25Index {
  const documents: BM25Index["documents"] = [];
  const df = new Map<string, number>();
  let totalLength = 0;

  for (const article of articles) {
    const tokens = tokenize(article.content + " " + article.title + " " + article.tags.join(" "));
    const terms = termFrequency(tokens);
    documents.push({ path: article.path, terms, length: tokens.length });
    totalLength += tokens.length;

    for (const term of terms.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  return {
    documents,
    df,
    avgLength: documents.length > 0 ? totalLength / documents.length : 0,
    totalDocs: documents.length,
  };
}

/**
 * Search the index for articles related to the given text.
 * Returns paths sorted by relevance score (descending).
 */
export function search(index: BM25Index, queryText: string, limit: number = 10): Array<{ path: string; score: number }> {
  if (index.totalDocs === 0) return [];

  const queryTerms = tokenize(queryText);
  const scores = new Map<string, number>();

  for (const doc of index.documents) {
    let score = 0;

    for (const term of queryTerms) {
      const tf = doc.terms.get(term) ?? 0;
      if (tf === 0) continue;

      const docFreq = index.df.get(term) ?? 0;
      const idf = Math.log((index.totalDocs - docFreq + 0.5) / (docFreq + 0.5) + 1);
      const tfNorm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (doc.length / index.avgLength)));
      score += idf * tfNorm;
    }

    if (score > 0) {
      scores.set(doc.path, score);
    }
  }

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([p, score]) => ({ path: p, score }));
}

/**
 * Extract keywords from text for compilation context matching.
 */
export function extractKeywords(text: string, limit: number = 20): string[] {
  const tokens = tokenize(text);
  const freq = termFrequency(tokens);

  // Simple keyword extraction: top terms by frequency, excluding very common words
  const stopwords = new Set([
    "the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
    "been", "have", "has", "had", "not", "but", "what", "all", "can", "will",
    "one", "its", "also", "into", "more", "other", "than", "then", "them",
    "these", "some", "would", "about", "which", "when", "their", "there",
    "each", "make", "like", "just", "over", "such", "take", "only", "very",
  ]);

  return [...freq.entries()]
    .filter(([term]) => !stopwords.has(term))
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([term]) => term);
}
