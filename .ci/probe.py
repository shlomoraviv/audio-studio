import json, subprocess, time, concurrent.futures, sys

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
d = json.load(open('live.json', encoding='utf-8'))
requested = d.get('requested_formats') or ([d] if d.get('url') else [])
for i, f in enumerate(requested):
    print('SELECTED', i, f.get('format_id'), f.get('ext'), f.get('protocol'),
          f.get('filesize') or f.get('filesize_approx'))
    open(f'url{i}.txt', 'w').write(f.get('url') or '')

print('WARP:', subprocess.run(['curl','-s','-m','10','-x','socks5h://127.0.0.1:40000','https://www.cloudflare.com/cdn-cgi/trace'], capture_output=True, text=True).stdout.replace('\n',' | '))

def curl(url, rng, timeout=60):
    cmd = ['curl', '-sS', '-L', '--proxy', 'socks5h://127.0.0.1:40000', '-r', rng,
           '--max-time', str(timeout), '-o', '/dev/null', '-w',
           '%{http_code} %{size_download} %{speed_download}', url]
    t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True)
    return {'out': r.stdout.strip(), 'err': r.stderr.strip()[:120], 'secs': round(time.time()-t0,2)}


def download_fast(url, size, workers=16, chunk=8*1024*1024, timeout=90):
    ranges = []
    a = 0
    while a < size:
        b = min(size - 1, a + chunk - 1)
        ranges.append((a, b))
        a = b + 1

    def part(idx):
        a, b = ranges[idx]
        for attempt in range(4):
            rr = curl(url, f'{a}-{b}', timeout=timeout)
            code = rr['out'].split()[0] if rr['out'].split() else '?'
            got = int((rr['out'].split() + ['0','0'])[1])
            want = b - a + 1
            if code == '206' and got == want:
                rr['idx'] = idx
                rr['ok'] = True
                return rr
            if attempt < 3:
                time.sleep(0.4 * (attempt + 1))
        rr['idx'] = idx
        rr['ok'] = False
        rr['range'] = f'{a}-{b}'
        return rr

    t = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        rs = list(ex.map(part, range(len(ranges))))
    wall = round(time.time() - t, 2)
    total = sum(int((r['out'].split() + ['0','0'])[1]) for r in rs if r.get('ok'))
    bad = [(r.get('idx'), r.get('range'), r['out'], r['err']) for r in rs if not r.get('ok')]
    print(f'FAST workers={workers} chunk={chunk//1048576}MB parts={len(ranges)} wall={wall}s bytes={total}/{size} rate={total/1048576/wall:.1f}MB/s bad={len(bad)}', flush=True)
    if bad:
        print('  bad sample:', bad[:10], flush=True)
    return bad


if requested:
    v = requested[0]
    u = v.get('url')
    size = int(v.get('filesize') or 0)
    if u and size:
        print('SIZE', size, flush=True)
        download_fast(u, size)
    if len(requested) > 1:
        a = requested[1]
        au, asz = a.get('url'), int(a.get('filesize') or 0)
        if au and asz:
            print('AUDIO SIZE', asz, flush=True)
            download_fast(au, asz, workers=16, chunk=8*1024*1024)
