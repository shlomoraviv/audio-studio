import json, subprocess, time, concurrent.futures

d = json.load(open('live.json', encoding='utf-8'))
formats = d.get('formats') or []
print('format count', len(formats))
for f in formats:
    if f.get('format_id') in ('136', '137', '140', '22', '135', '18'):
        print('FMT', f.get('format_id'), f.get('ext'), f.get('protocol'),
              f.get('filesize') or f.get('filesize_approx'),
              'fragments', len(f.get('fragments') or []),
              'urlrange', 'range=' in (f.get('url') or ''))

requested = d.get('requested_formats') or ([d] if d.get('url') else [])
for i, f in enumerate(requested):
    print('SELECTED', i, f.get('format_id'), f.get('ext'), f.get('protocol'),
          f.get('filesize') or f.get('filesize_approx'),
          'fragments', len(f.get('fragments') or []))
    u = f.get('url') or ''
    print('URL', u[:240])
    open(f'url{i}.txt', 'w').write(u)


def curl(url, rng, timeout=60):
    cmd = ['curl', '-sS', '--proxy', 'socks5h://127.0.0.1:40000', '-r', rng,
           '--max-time', str(timeout), '-o', '/dev/null', '-w',
           '%{http_code} %{size_download} %{speed_download}', url]
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.stdout.strip() + (' ERR ' + r.stderr.strip()[:200] if r.stderr.strip() else '')


if requested:
    u = requested[0].get('url')
    if u:
        t = time.time()
        print('SINGLE 10MB:', curl(u, '0-10485759'), 'secs', round(time.time() - t, 2), flush=True)

        def part(i):
            a = i * 4 * 1024 * 1024
            b = a + 4 * 1024 * 1024 - 1
            t0 = time.time()
            res = curl(u, f'{a}-{b}', timeout=90)
            return i, res, round(time.time() - t0, 2)

        t = time.time()
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            rs = list(ex.map(part, range(8)))
        print('PARALLEL 8x4MB total secs', round(time.time() - t, 2))
        for r in rs:
            print('  part', r)
