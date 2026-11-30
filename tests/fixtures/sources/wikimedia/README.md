# I1 Wikimedia Commons & Wikidata Fixtures

- **Source:** Hand-written from `docs/sources/I1-wikimedia-commons.md` and `apps/api/src/images/wikimedia.ts`.
- **Date:** 2026-11-27
- **Status:** Hand-written using exact MediaWiki Action API `formatversion=2` and Wikidata `wbgetentities` shapes.

## Files

- `accepted-licences.json` — `imageinfo` pages with CC BY-SA 4.0, CC BY 4.0, and CC0 1.0 licences.
- `rejected-licences.json` — `imageinfo` pages with CC BY-NC 4.0, CC BY-ND 4.0, and unknown licences.
- `missing-attribution.json` — `imageinfo` page with CC BY 4.0 lacking `Artist`, `Credit`, and `Attribution`.
- `licence-url-changed.json` — pair of responses where the licence URL changed between first discovery and re-check.
- `wikidata-with-fide.json` — Wikidata search + `wbgetentities` response with `P1440` FIDE id, `P18` image, and `P373` Commons category.
- `wikidata-without-fide.json` — Wikidata search + `wbgetentities` response with no `P1440` FIDE id.
