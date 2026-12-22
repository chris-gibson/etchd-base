"""Recheck a saved journal against a fuzzer oracle without starting a service."""
import argparse
import gzip
import json
from collections import Counter
from pathlib import Path


def records(path):
    with gzip.open(path, 'rt', encoding='utf8') as file:
        for line in file:
            yield json.loads(line)


def check(condition, message):
    if not condition:
        raise ValueError(message)


def audit(run, reference=None):
    report = json.loads((run / 'result.json').read_text())
    reference = reference or run
    same_run = reference.resolve() == run.resolve()
    other = json.loads((reference / 'result.json').read_text())
    for field in ('seed', 'size', 'rounds', 'profiles', 'snapshots', 'commits', 'modelDigest'):
        check(report[field] == other[field], 'Mismatched oracle configuration: ' + field)
    models = {m['key']: m for m in records(reference / 'expected.ndjson.gz')}
    check(len(models) == report['profiles'], 'Unexpected oracle size')
    ids, commit_ids, commit_for = {}, {}, {}
    seen = Counter()
    clock = 0
    for event in records(run / 'journal.ndjson.gz'):
        clock += 1
        row, meta = event['resource'], event['meta']
        rid = row['id']
        label = f'clock {clock}, resource {rid}'
        check(event['clock'] == str(clock), label + ': discontinuous clock')
        if rid not in ids:
            key = meta.get('idempotencyKey')
            check(key in models and seen[key] == 0, label + ': unexpected or duplicate create')
            ids[rid] = key
        key = ids[rid]
        m = models[key]
        if same_run:
            check(rid == m['id'], label + ': ID differs from create response')
        index = seen[key]
        check(index < len(m['snapshots']), label + ': extra snapshot')
        want = m['snapshots'][index]
        corr, body = want['correlation'], want['body']
        if not same_run and corr.startswith('race-'):
            # Different schedules may choose any of the submitted names.
            prefix = f'race-{m["index"]}-'
            legal = {prefix + str(n): f'Racer {n}' for n in range(report.get('raceWidth', 8))}
            corr = meta['correlationId']
            check(corr in legal, label + ': unknown race winner')
            body = dict(body, firstName=legal[corr])
        check(row['version'] == index + 1 == want['version'], label + ': wrong version')
        check(row['action'] == want['action'] and row['resource'] == body, label + ': wrong action or body')
        check(row['updatedBy'] == row['ownerId'] == meta['actor'] == m['owner'], label + ': owner or actor')
        check(row['deleted'] is False and row['updatedAt'] == event['createdAt'], label + ': audit fields')
        check(meta.get('idempotencyKey') == (None if index else key), label + ': wrong idempotency key')
        check(meta['correlationId'] == corr, label + ': wrong correlation ID')
        group = (key, corr)
        commit = meta['commitId']
        check(commit_for.setdefault(group, commit) == commit, label + ': split atomic commit')
        if commit in commit_ids:
            check(commit_ids[commit] == (group, clock-1), label + ': reused or interleaved commit')
        commit_ids[commit] = (group, clock)
        seen[key] += 1
    check(clock == report['snapshots'], 'Journal truncated')
    check(len(commit_ids) == report['commits'], 'Wrong number of commits')
    for key, m in models.items():
        check(seen[key] == len(m['snapshots']), 'Missing snapshot for ' + key)
    return {'store': report['store'], 'seed': report['seed'], 'snapshots': clock, 'commits': len(commit_ids)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path, nargs='+', help='Per-store result directories')
    parser.add_argument('--reference', type=Path, help='Same workload, independently executed on another store')
    args = parser.parse_args()
    for directory in args.run:
        print(json.dumps(audit(directory, args.reference)))
