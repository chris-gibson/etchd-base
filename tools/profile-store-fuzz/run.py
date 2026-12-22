"""Run the profile fuzzer in fresh, isolated stores on loopback."""
import argparse
import hashlib
import concurrent.futures
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = Path(__file__).resolve().parent
STORES = ['memory', 'pg17', 'pg18', 'node-sqlite', 'bun-sqlite', 'libsql-file', 'libsql-server']
LIBSQL = 'ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67'


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True).strip()


def provision(store, containers):
    postgres = store.startswith('pg')
    port = 5432 if postgres else 8080
    password = secrets.token_hex(16)
    # Without the interval, this libSQL server can stop accepting writes: github.com/tursodatabase/libsql/issues/2286
    flags = ['-e', 'POSTGRES_PASSWORD=' + password] if postgres else ['-e', 'SQLD_CHECKPOINT_INTERVAL_S=5']
    image = 'postgres:' + store[2:] if postgres else LIBSQL
    cid = docker('run', '--detach', '--rm', '-p', f'127.0.0.1::{port}', *flags, image)
    containers.append(cid)
    addr = docker('port', cid, f'{port}/tcp').splitlines()[0]
    url = f'postgres://postgres:{password}@{addr}/postgres' if postgres else 'http://' + addr
    for _ in range(120):
        if postgres:
            if subprocess.run(['docker', 'exec', cid, 'pg_isready', '-h', '127.0.0.1'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
        else:
            try:
                with urllib.request.urlopen(url + '/health', timeout=2):
                    break
            except OSError:
                pass
        time.sleep(0.25)
    else:
        raise RuntimeError('Container startup timed out')
    return url, docker('inspect', '--format', '{{.Image}}', cid)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--base', type=Path, default=HERE.parents[1])
    p.add_argument('--service', type=Path)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--seed', type=int, default=19770329)
    p.add_argument('--profiles', type=int, default=128)
    p.add_argument('--rounds', type=int, default=4)
    p.add_argument('--concurrency', type=int, default=2)
    p.add_argument('--contract-steps', type=int, default=64)
    p.add_argument('--rate', type=int, default=20, help='HTTP requests per second per backend (0 for unlimited)')
    p.add_argument('--race-width', type=int, default=2, help='Clients contending on one resource')
    p.add_argument('--jobs', type=int, default=1)
    p.add_argument('--stores', nargs='+', choices=STORES, default=STORES)
    a = p.parse_args()
    if min(a.profiles, a.rounds, a.concurrency, a.jobs, a.contract_steps) < 1 or not 0 <= a.seed < 2**32:
        p.error('Counts must be positive and seed must be an unsigned 32-bit integer')
    if a.rate < 0 or a.race_width < 2:
        p.error('Rate must be nonnegative and race width at least two')
    if len(set(a.stores)) != len(a.stores):
        p.error('Duplicate stores')
    base = a.base.resolve()
    service = (a.service or base / 'examples/profile-service').resolve()
    a.output = a.output.resolve()
    a.output.mkdir(parents=True, exist_ok=False)

    def fingerprint(files, root):
        h = hashlib.sha256()
        for path in sorted(files):
            h.update(str(path.relative_to(root)).encode() + b'\0' + path.read_bytes() + b'\0')
        return h.hexdigest()

    library_files = [file for dist in [base/'dist', base/'stores/etchd-postgres/dist',
                     base/'stores/etchd-sqlite-libsql/dist'] for file in dist.rglob('*.js')]
    manifest = {'seed': a.seed, 'profiles': a.profiles, 'rounds': a.rounds, 'stores': a.stores,
                'concurrency': a.concurrency, 'jobs': a.jobs, 'contractSteps': a.contract_steps,
                'requestsPerSecond': a.rate, 'raceWidth': a.race_width,
                'serviceSourceSha256': fingerprint((service/'src').glob('*.ts'), service),
                'libraryBuildSha256': fingerprint(library_files, base)}
    (a.output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')

    def one(store):
        result = a.output / store
        result.mkdir()
        containers = []
        try:
            with tempfile.TemporaryDirectory(prefix='etchd-fuzz-') as data:
                env = dict(os.environ, BASE_DIR=str(base), SERVICE_DIR=str(service), RUN_DIR=data,
                           STORE=store, STORE_URL='', IMAGE_ID='', RESULT_DIR=str(result),
                           FUZZ_SECRET=secrets.token_hex(32), NODE_BIN=shutil.which('node') or 'node')
                if store.startswith('pg') or store == 'libsql-server':
                    env['STORE_URL'], env['IMAGE_ID'] = provision(store, containers)
                with (result / 'run.log').open('w') as out:
                    subprocess.run([env['NODE_BIN'], str(HERE / 'workload.mjs'), str(a.seed),
                                    str(a.profiles), str(a.rounds), str(a.concurrency), str(a.race_width), str(a.rate)],
                                   env=env, stdout=out, stderr=subprocess.STDOUT, check=True)
                    runtime = 'bun' if store == 'bun-sqlite' else env['NODE_BIN']
                    subprocess.run([runtime, str(HERE / 'contract.mjs'), str(a.seed), str(a.contract_steps), str(a.rate)],
                                   env=env, stdout=out, stderr=subprocess.STDOUT, check=True)
            print(store, 'PASS', flush=True)
            return True
        except Exception as err:
            for cid in containers:
                with (result / 'database.log').open('w') as log:
                    subprocess.run(['docker', 'logs', '--tail', '300', cid], stdout=log, stderr=log)
                    subprocess.run(['docker', 'inspect', '--format', '{{json .State}}', cid], stdout=log)
            print(store, 'FAIL', err, file=sys.stderr, flush=True)
            return False
        finally:
            for cid in containers:
                docker('stop', cid)
    with concurrent.futures.ThreadPoolExecutor(a.jobs) as pool:
        results = list(pool.map(one, a.stores))
    if not all(results):
        return 1
    reports = [json.loads((a.output/store/'result.json').read_text()) for store in a.stores]
    for field in ['profiles', 'snapshots', 'commits', 'modelDigest', 'statuses']:
        if any(report[field] != reports[0][field] for report in reports):
            raise RuntimeError('Verified stores diverged on ' + field)
    return 0


if __name__ == '__main__':
    sys.exit(main())
