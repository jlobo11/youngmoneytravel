#!/usr/bin/env python3
"""
Process scraped Young Money backpacking articles:
  1. Generate a 2-sentence summary of each article
  2. Extract travel recommendations (Country, City, Type, Name, Notes)
  3. Output a CSV spreadsheet

Usage:
  python process_articles.py                          # Process all articles
  python process_articles.py --dry-run                # Process only first 2 articles
  python process_articles.py --input path/to/file.json
  python process_articles.py --output path/to/output.csv
"""

import argparse
import json
import os
import sys
import time

try:
    import anthropic
except ImportError:
    sys.exit("Missing dependency: pip install anthropic")

try:
    import pandas as pd
except ImportError:
    sys.exit("Missing dependency: pip install pandas")

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass  # dotenv is optional; user can set env vars directly

try:
    from tqdm import tqdm
except ImportError:
    # Fallback: simple progress wrapper
    def tqdm(iterable, **kwargs):
        desc = kwargs.get("desc", "")
        items = list(iterable)
        total = len(items)
        for i, item in enumerate(items):
            print(f"  {desc} [{i + 1}/{total}]")
            yield item


PROMPT_TEMPLATE = """You are analyzing a travel blog article. Please provide:

1. A 2-sentence summary of the article.
2. A list of ALL specific travel recommendations mentioned. For each recommendation, extract:
   - Country
   - City (if mentioned, otherwise leave blank)
   - Type: one of "Bar", "Restaurant", "Food", "Activity", "Accommodation", "Transport", "Neighborhood", "General Tip"
   - Name: the specific name of the place, activity, or item
   - Additional Notes: any extra detail (e.g., "order the pad thai", "book in advance", price info)

If the article contains no specific recommendations (e.g., it's a general reflection piece), return an empty recommendations list.

Return your response as valid JSON only (no markdown, no code blocks) with this exact structure:
{{
    "summary": "Two sentence summary here.",
    "recommendations": [
        {{
            "country": "Thailand",
            "city": "Bangkok",
            "type": "Restaurant",
            "name": "Jay Fai",
            "notes": "Famous for crab omelette. Expect long waits."
        }}
    ]
}}

Article Title: {title}

Article Body:
{body}"""


def load_articles(path):
    """Load the JSON file exported by the Tampermonkey scraper."""
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)

    articles = data.get("articles", data)  # support both wrapped and raw formats
    if isinstance(articles, dict):
        articles = list(articles.values())

    print(f"Loaded {len(articles)} articles from {path}")
    return articles


def build_prompt(title, body, max_body_chars=12000):
    """Build the LLM prompt for a single article, truncating body if needed."""
    truncated = body[:max_body_chars]
    if len(body) > max_body_chars:
        truncated += "\n\n[... body truncated for length ...]"
    return PROMPT_TEMPLATE.format(title=title, body=truncated)


def parse_llm_response(text):
    """Parse JSON from the LLM response, handling markdown code blocks."""
    cleaned = text.strip()

    # Strip markdown code blocks if present
    if cleaned.startswith("```"):
        lines = cleaned.split("\n")
        # Remove first line (```json or ```) and last line (```)
        start = 1
        end = len(lines) - 1
        if lines[end].strip() == "```":
            cleaned = "\n".join(lines[start:end])
        else:
            cleaned = "\n".join(lines[start:])

    return json.loads(cleaned.strip())


def process_article(client, model, title, body):
    """Send a single article to Claude and parse the structured response."""
    prompt = build_prompt(title, body)

    message = client.messages.create(
        model=model,
        max_tokens=4096,
        messages=[{"role": "user", "content": prompt}],
    )

    response_text = message.content[0].text
    return parse_llm_response(response_text)


def main():
    parser = argparse.ArgumentParser(
        description="Process scraped Young Money articles into a recommendations spreadsheet"
    )
    parser.add_argument(
        "--input",
        default=os.getenv(
            "INPUT_JSON",
            os.path.join(os.path.dirname(__file__), "..", "data", "youngmoney_backpacking_articles.json"),
        ),
        help="Path to scraped articles JSON",
    )
    parser.add_argument(
        "--output",
        default=os.getenv(
            "OUTPUT_CSV",
            os.path.join(os.path.dirname(__file__), "..", "data", "recommendations.csv"),
        ),
        help="Path for output CSV",
    )
    parser.add_argument(
        "--output-xlsx",
        default=os.getenv(
            "OUTPUT_XLSX",
            os.path.join(os.path.dirname(__file__), "..", "data", "recommendations.xlsx"),
        ),
        help="Path for optional Excel output",
    )
    parser.add_argument(
        "--model",
        default=os.getenv("MODEL", "claude-sonnet-4-20250514"),
        help="Claude model to use",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Process only the first 2 articles (for testing)",
    )
    args = parser.parse_args()

    # Validate input file exists
    if not os.path.isfile(args.input):
        sys.exit(
            f"Input file not found: {args.input}\n"
            "Run the Tampermonkey scraper first (Task 1) to generate the JSON file."
        )

    # Validate API key
    api_key = os.getenv("ANTHROPIC_API_KEY")
    if not api_key:
        sys.exit(
            "ANTHROPIC_API_KEY not set.\n"
            "Set it via environment variable or in a .env file in the python/ directory."
        )

    articles = load_articles(args.input)
    if args.dry_run:
        articles = articles[:2]
        print("DRY RUN: processing only the first 2 articles")

    client = anthropic.Anthropic(api_key=api_key)
    all_rows = []

    for article in tqdm(articles, desc="Processing"):
        title = article.get("title", "Unknown")
        url = article.get("url", "")
        body = article.get("body", "")

        try:
            result = process_article(client, args.model, title, body)
            summary = result.get("summary", "")
            recommendations = result.get("recommendations", [])

            if not recommendations:
                all_rows.append(
                    {
                        "Article Title": title,
                        "Article URL": url,
                        "Summary": summary,
                        "Country": "",
                        "City": "",
                        "Type": "",
                        "Name": "",
                        "Additional Notes": "No specific recommendations found",
                    }
                )
            else:
                for rec in recommendations:
                    all_rows.append(
                        {
                            "Article Title": title,
                            "Article URL": url,
                            "Summary": summary,
                            "Country": rec.get("country", ""),
                            "City": rec.get("city", ""),
                            "Type": rec.get("type", ""),
                            "Name": rec.get("name", ""),
                            "Additional Notes": rec.get("notes", ""),
                        }
                    )

        except json.JSONDecodeError as e:
            print(f"\n  JSON parse error for '{title}': {e}")
            all_rows.append(
                {
                    "Article Title": title,
                    "Article URL": url,
                    "Summary": "ERROR: Could not parse LLM response",
                    "Country": "",
                    "City": "",
                    "Type": "",
                    "Name": "",
                    "Additional Notes": str(e),
                }
            )
        except Exception as e:
            print(f"\n  Error processing '{title}': {e}")
            all_rows.append(
                {
                    "Article Title": title,
                    "Article URL": url,
                    "Summary": f"ERROR: {e}",
                    "Country": "",
                    "City": "",
                    "Type": "",
                    "Name": "",
                    "Additional Notes": "",
                }
            )

        # Rate limiting between API calls
        time.sleep(1.0)

    # Build DataFrame and export
    df = pd.DataFrame(all_rows)

    # Ensure output directory exists
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)

    df.to_csv(args.output, index=False, encoding="utf-8")
    print(f"\nCSV written to {args.output} ({len(df)} rows from {len(articles)} articles)")

    # Try Excel export
    try:
        import openpyxl  # noqa: F401

        os.makedirs(os.path.dirname(os.path.abspath(args.output_xlsx)), exist_ok=True)
        df.to_excel(args.output_xlsx, index=False, engine="openpyxl")
        print(f"Excel written to {args.output_xlsx}")
    except ImportError:
        print("openpyxl not installed — skipping Excel export (CSV is still available)")
    except Exception as e:
        print(f"Excel export failed: {e} (CSV is still available)")


if __name__ == "__main__":
    main()
