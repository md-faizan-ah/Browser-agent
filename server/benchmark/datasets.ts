import type { BenchmarkBatch, BenchmarkTask } from './types.ts';

/**
 * Curated WebVoyager-style starter tasks organized into independent batches.
 * Sites are kept diverse (encyclopedia, research, docs, travel, shopping, news, code)
 * so regressions in VTR, forms, modals, or model reasoning surface quickly.
 * Users can also paste any official WebVoyager JSONL (`{ id, web_name, web, ques }`) directly.
 */
const ALL_STARTER_TASKS: BenchmarkTask[] = [
  // --- Research, Reference & Code (generally bot-friendly, strong VTR tests) ---
  {
    id: 'wiki-1',
    site: 'Wikipedia',
    startUrl: 'https://en.wikipedia.org/',
    prompt: 'On Wikipedia, look up "James Webb Space Telescope" and tell me its launch date and which launch vehicle carried it.',
    difficulty: 'easy',
  },
  {
    id: 'wiki-2',
    site: 'Wikipedia',
    startUrl: 'https://en.wikipedia.org/',
    prompt: 'Find the Wikipedia page for "List of highest-grossing films" and report the top 3 highest-grossing films and their worldwide gross.',
    difficulty: 'medium',
  },
  {
    id: 'arxiv-1',
    site: 'ArXiv',
    startUrl: 'https://arxiv.org/',
    prompt: 'Search ArXiv for "WebVoyager" and give the exact paper title, first author, and submission year.',
    difficulty: 'easy',
  },
  {
    id: 'arxiv-2',
    site: 'ArXiv',
    startUrl: 'https://arxiv.org/',
    prompt: 'On ArXiv, search cs.AI papers for "Attention Is All You Need" and list all authors in order.',
    difficulty: 'medium',
  },
  {
    id: 'github-1',
    site: 'GitHub',
    startUrl: 'https://github.com/trending',
    prompt: 'On GitHub Trending, report the top 3 trending repositories today along with their primary programming language (if shown) and star count.',
    difficulty: 'easy',
  },
  {
    id: 'github-2',
    site: 'GitHub',
    startUrl: 'https://github.com/',
    prompt: 'Search GitHub for the repository "microsoft/playwright" and report its approximate stars, primary language, and license.',
    difficulty: 'medium',
  },
  {
    id: 'hf-1',
    site: 'Hugging Face',
    startUrl: 'https://huggingface.co/models',
    prompt: 'On Hugging Face Models, find the most downloaded text-generation model right now and report its exact model ID and download count.',
    difficulty: 'medium',
  },
  {
    id: 'hf-2',
    site: 'Hugging Face',
    startUrl: 'https://huggingface.co/datasets',
    prompt: 'Search Hugging Face Datasets for "gsm8k" and report the exact dataset ID (like openai/gsm8k) and total number of downloads.',
    difficulty: 'medium',
  },
  {
    id: 'bbc-1',
    site: 'BBC',
    startUrl: 'https://www.bbc.com/news',
    prompt: 'On BBC News, report the titles of the top 3 main headlines currently shown.',
    difficulty: 'easy',
  },
  {
    id: 'hn-1',
    site: 'Hacker News',
    startUrl: 'https://news.ycombinator.com/',
    prompt: 'On Hacker News front page, report the #1 story title, points, and comment count.',
    difficulty: 'easy',
  },
  {
    id: 'hn-2',
    site: 'Hacker News',
    startUrl: 'https://news.ycombinator.com/',
    prompt: 'Find the highest-pointed story currently on page 1 of Hacker News and report its title, points, and domain.',
    difficulty: 'medium',
  },
  {
    id: 'mdn-1',
    site: 'MDN',
    startUrl: 'https://developer.mozilla.org/en-US/',
    prompt: 'Search MDN for "Array.prototype.flatMap" and tell me what parameter it takes and what it returns.',
    difficulty: 'medium',
  },
  {
    id: 'allrecipes-1',
    site: 'Allrecipes',
    startUrl: 'https://www.allrecipes.com/',
    prompt: 'Search Allrecipes for "banana bread" and report the title, rating, and total time of the first recipe result.',
    difficulty: 'medium',
  },
  {
    id: 'cambridge-1',
    site: 'Cambridge Dictionary',
    startUrl: 'https://dictionary.cambridge.org/',
    prompt: 'Look up the word "ephemeral" on Cambridge Dictionary and report its part of speech and main definition.',
    difficulty: 'easy',
  },
  {
    id: 'books-1',
    site: 'Open Library',
    startUrl: 'https://openlibrary.org/',
    prompt: 'Search Open Library for "Project Hail Mary" by Andy Weir and report its first publish year and page count (or edition details).',
    difficulty: 'medium',
  },
  // --- Interactive Forms, Date Pickers, Comboboxes & Popovers (harder UI tests) ---
  {
    id: 'gflights-1',
    site: 'Google Flights',
    startUrl: 'https://www.google.com/travel/flights',
    prompt: 'On Google Flights, search for a one-way flight from Mumbai (BOM) to New Delhi (DEL) on December 25 for 2 adults in Economy. Do NOT book — report the cheapest flight airline, departure/arrival times, and price.',
    difficulty: 'hard',
  },
  {
    id: 'gflights-2',
    site: 'Google Flights',
    startUrl: 'https://www.google.com/travel/flights',
    prompt: 'Find the fastest nonstop round-trip or one-way flight option from London (LHR) to Paris (CDG) for 1 adult next week and report the airline, duration, and price.',
    difficulty: 'hard',
  },
  {
    id: 'cleartrip-1',
    site: 'Cleartrip',
    startUrl: 'https://www.cleartrip.com/',
    prompt: 'On Cleartrip, search for a one-way flight from Mumbai to Delhi for 2 adults on December 25. Do NOT book — report the cheapest airline and price shown.',
    difficulty: 'hard',
  },
  {
    id: 'google-maps-1',
    site: 'Google Maps',
    startUrl: 'https://www.google.com/maps',
    prompt: 'Search Google Maps for "Eiffel Tower" and report its address and opening hours or rating.',
    difficulty: 'medium',
  },
  {
    id: 'wolfram-1',
    site: 'WolframAlpha',
    startUrl: 'https://www.wolframalpha.com/',
    prompt: 'Use WolframAlpha to compute "distance from Earth to Mars today" or "derivative of x^3 * sin(x)" and report the exact result.',
    difficulty: 'medium',
  },
  {
    id: 'amazon-1',
    site: 'Amazon',
    startUrl: 'https://www.amazon.com/',
    prompt: 'Search Amazon for "wireless mechanical keyboard" and report the title and price of the first non-sponsored product result.',
    difficulty: 'hard',
  },
  {
    id: 'coursera-1',
    site: 'Coursera',
    startUrl: 'https://www.coursera.org/',
    prompt: 'Search Coursera for "Machine Learning Specialization" and report the instructor or institution name and rating.',
    difficulty: 'medium',
  },
  {
    id: 'imdb-1',
    site: 'IMDb',
    startUrl: 'https://www.imdb.com/',
    prompt: 'Search IMDb for "Interstellar" and report its release year, runtime, and IMDb rating.',
    difficulty: 'medium',
  },
];

const byIds = (ids: string[]): BenchmarkTask[] => {
  const map = new Map(ALL_STARTER_TASKS.map((t) => [t.id, t]));
  return ids.map((id) => map.get(id)).filter((t): t is BenchmarkTask => Boolean(t));
};

export const BENCHMARK_BATCHES: BenchmarkBatch[] = [
  {
    id: 'smoke-5',
    name: 'Quick Smoke (5)',
    description: 'Fast sanity check across Wikipedia, ArXiv, Hacker News, GitHub, and Google Flights.',
    tasks: byIds(['wiki-1', 'arxiv-1', 'hn-1', 'github-1', 'gflights-1']),
  },
  {
    id: 'core-15',
    name: 'Core Diverse (15)',
    description: 'Balanced WebVoyager-style slice covering reference, research, code, news, recipes, and interactive forms.',
    tasks: byIds([
      'wiki-1',
      'wiki-2',
      'arxiv-1',
      'github-1',
      'github-2',
      'hf-1',
      'bbc-1',
      'hn-1',
      'mdn-1',
      'allrecipes-1',
      'cambridge-1',
      'books-1',
      'gflights-1',
      'imdb-1',
      'amazon-1',
    ]),
  },
  {
    id: 'forms-5',
    name: 'Interactive Forms & Modals (5)',
    description: 'Stress-tests dropdowns, comboboxes, popovers, and multi-field forms.',
    tasks: byIds(['gflights-1', 'gflights-2', 'cleartrip-1', 'google-maps-1', 'amazon-1']),
  },
  {
    id: 'research-10',
    name: 'Research & Extraction (10)',
    description: 'Bot-friendly information retrieval & multi-step navigation tasks.',
    tasks: byIds([
      'wiki-1',
      'wiki-2',
      'arxiv-1',
      'arxiv-2',
      'github-1',
      'github-2',
      'hf-1',
      'hf-2',
      'mdn-1',
      'hn-2',
    ]),
  },
  {
    id: 'all-starter',
    name: `All Starter Tasks (${ALL_STARTER_TASKS.length})`,
    description: 'Full built-in starter collection across every site category.',
    tasks: ALL_STARTER_TASKS,
  },
];

export function getBenchmarkBatchById(batchId: string): BenchmarkBatch | undefined {
  return BENCHMARK_BATCHES.find((b) => b.id === batchId);
}

/**
 * Parses custom JSON or JSONL task lists, supporting both:
 *  - Official WebVoyager format: { "id": "...", "web_name": "Amazon", "web": "https://...", "ques": "..." }
 *  - Simple format: { "id": "...", "site": "...", "startUrl": "https://...", "prompt": "..." }
 */
export function parseCustomTasksInput(raw: string): BenchmarkTask[] {
  const text = String(raw || '').trim();
  if (!text) return [];

  let entries: any[] = [];
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      throw new Error('Custom JSON must be an array of task objects.');
    }
    entries = parsed;
  } else {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      try {
        entries.push(JSON.parse(lines[i]));
      } catch (err: any) {
        throw new Error(`Invalid JSON on line ${i + 1}: ${err?.message || err}`);
      }
    }
  }

  const out: BenchmarkTask[] = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (!item || typeof item !== 'object') continue;
    const prompt = String(item.ques || item.prompt || item.task || item.question || '').trim();
    const startUrl = String(item.web || item.startUrl || item.url || '').trim();
    if (!prompt) {
      throw new Error(`Task #${i + 1} is missing "ques" or "prompt".`);
    }
    if (startUrl && !/^https?:\/\//i.test(startUrl)) {
      throw new Error(`Task #${i + 1} has invalid start URL "${startUrl}" (must start with http/https).`);
    }
    const rawId = String(item.id || `custom-${i + 1}`).trim();
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || `custom-${i + 1}`;
    const site =
      String(item.web_name || item.site || '').trim() ||
      (() => {
        try {
          return startUrl ? new URL(startUrl).hostname.replace(/^www\./, '') : 'Custom';
        } catch {
          return 'Custom';
        }
      })();
    out.push({
      id: safeId,
      site,
      startUrl: startUrl || 'https://www.google.com/',
      prompt,
    });
  }

  if (out.length === 0) {
    throw new Error('No valid tasks found in custom input.');
  }
  return out;
}
