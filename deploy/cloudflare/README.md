# Public workbench cache rule

The sealed HTML at the public entry points contains no account data. Its
origin response allows shared reuse for 30 seconds and requires browser
revalidation. The embedded report revision also scopes every follow-up query.
The origin sends immutable caching headers for versioned public objects. The
live catalog and flow index remain uncacheable. Private pages, session reads,
authenticated APIs, errors and query strings are outside this rule.

## Apply with the zone owner's credentials

Cloudflare's [default behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)
does not make HTML or JSON cacheable. Inspect the serving zone's
`http_request_cache_settings` entry point, save the previous rule and order,
and check overlaps with Cloudflare Trace. Use the
[rule settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)
that bypass the cache without explicit origin instructions. Never override
the response TTL, use a custom cache key or turn on cache-everything for the site.

Add [workbench-public-reader.json](workbench-public-reader.json) to the existing
ruleset using `POST /zones/{zone_id}/rulesets/{ruleset_id}/rules`, or update
the single rule with ref `workbench_public_reader` using
`PATCH /zones/{zone_id}/rulesets/{ruleset_id}/rules/{rule_id}`. Retire the
superseded `workbench_public_report_indexes` rule if it is present. Preserve
all other rules. See the [Rulesets API](https://developers.cloudflare.com/cache/how-to/cache-rules/create-api/).

## Verify and roll back

After publishing, restoring a snapshot or rolling back, [purge the exact
public entry URLs](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-single-file/)
in the rule. Allow the shared lifetime to elapse if purging is unavailable.
Do not purge immutable files when publishing a compatible release. Check
two sequential GETs in one point of presence.

~~~sh
for uri in / /reports /reports/latest /topics /research /api/session; do
  for attempt in 1 2; do
    curl --silent --show-error --compressed --dump-header - --output /dev/null \
      --write-out 'TTFB %{time_starttransfer}s\n' "https://workbench.sage.org.ai$uri" |
      grep -iE '^(HTTP/|TTFB|age:|cache-control:|cf-ray:|cf-cache-status:)'
  done
done
~~~

Require a repeated public hit with the expected report revision, CSP and no
Set-Cookie. Verify anonymous and signed-in responses contain the same public
HTML. Check that `/research` and `/api/session` stay `no-store` without hits.
Test a pinned report, login and session change. Disable just this rule and
purge the affected entry URLs on any inconsistency. The website works without
the rule, including the same route preload and snapshot checks at the origin.
