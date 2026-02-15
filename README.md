# Young Money Travel Recommendations Scraper

Scrapes travel articles from the [Young Money backpacking archive](https://www.youngmoney.co/s/backpacking/archive?sort=new), then extracts structured travel recommendations (bars, restaurants, activities, etc.) into a spreadsheet.

## How It Works

**Task 1 — Tampermonkey Userscript** (`userscript/`): Runs in your browser, collects all article URLs from the backpacking archive, fetches each article's title and full body text, and exports a JSON file.

**Task 2 — Python Script** (`python/`): Reads the JSON from Task 1, sends each article to the Claude API for summarization and recommendation extraction, and outputs a CSV/Excel spreadsheet.

## Task 1: Scrape Articles

### Prerequisites

- [Tampermonkey](https://www.tampermonkey.net/) browser extension installed

### Setup

1. Open Tampermonkey in your browser and click "Create a new script"
2. Delete the template content
3. Paste the entire contents of `userscript/youngmoney-backpacking-scraper.user.js`
4. Save (Ctrl+S)

### Usage

1. Navigate to https://www.youngmoney.co/s/backpacking/archive?sort=new
2. A floating control panel appears in the bottom-right corner
3. Click **Start** — the script will:
   - Collect all article URLs from the archive (via Substack's internal API)
   - Fetch each article's HTML in the background and extract title + body
   - Show real-time progress in the panel
4. When complete, click **Export JSON** to download `youngmoney_backpacking_articles.json`
5. Move the JSON file to the `data/` directory

### Features

- **Pause/Resume**: Click Pause to stop mid-scrape. Click Start to resume from where you left off.
- **Auto-resume**: If the page reloads during scraping, the script detects the interrupted state and offers to resume.
- **Three fallback strategies** for collecting article URLs (API with section filter, API with client-side filter, DOM scraping).
- **Polite delays** (800-1500ms) between requests.

## Task 2: Process Articles into Spreadsheet

### Prerequisites

- Python 3.9+
- An [Anthropic API key](https://console.anthropic.com/)

### Setup

```bash
cd python
pip install -r requirements.txt
cp .env.example .env
# Edit .env and add your ANTHROPIC_API_KEY
```

### Usage

```bash
# Test with first 2 articles
python process_articles.py --dry-run

# Process all articles
python process_articles.py

# Custom paths
python process_articles.py --input ../data/youngmoney_backpacking_articles.json --output ../data/recommendations.csv
```

### Output

A CSV (and optionally Excel) file with columns:

| Article Title | Article URL | Summary | Country | City | Type | Name | Additional Notes |
|---|---|---|---|---|---|---|---|

Each row is a single recommendation. Articles with multiple recommendations have multiple rows.

**Type** values: Bar, Restaurant, Food, Activity, Accommodation, Transport, Neighborhood, General Tip

## Project Structure

```
youngmoneytravel/
  userscript/
    youngmoney-backpacking-scraper.user.js   # Task 1: Browser scraper
  python/
    process_articles.py                      # Task 2: LLM processing
    requirements.txt
    .env.example
  data/                                      # Output directory (gitignored content)
    .gitkeep
```
