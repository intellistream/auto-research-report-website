# Speculative Decoding

The live technical topic has three sections: mechanism guide, problem-driven analysis, and PR trends.

- Guide: `src/pages/SpecDecGuide.tsx`.
- Analysis: `src/pages/specdec-analysis.ts`, `src/pages/specdec-evidence.ts`, and `src/pages/SpecDecAnalysis.tsx`. Update canonical evidence and problem associations from original sources.
- PR trends: `src/pages/SpecDecCommunity.tsx`, backed by the current daily-report candidate index in `public/word-reports/topics.json`. Daily imports call `scripts/specdec_curation.py`; the original 105 candidate IDs remain independent of publication metadata.

The former survey, research report and weekly snapshots are retired from the website. Do not republish or maintain them as website assets. The original versions remain in repository history.

## Checks

```sh
python3 -m unittest discover -s scripts
npm ci
npm test
npm run build
```
