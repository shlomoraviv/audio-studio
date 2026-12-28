import json, subprocess, time, concurrent.futures, sys

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
d = json.load(open('live.json', encoding='utf-8'))
requested = d.get('requested_formats') or ([d] if d.get('url') else [])
for i, f in enumerate(requested):
    print('SELECTED', i, f.get('format_id'), f.get('ext'), f.get('protocol'),
          f.get('filesize') or f.get('filesize_approx'))
    open(f'url{i}.txt', 'w').write(f.get('url') or '')

print('WARP:', subprocess.run(['curl','-s','-m','10','-x','socks5h://127.0.0.1:40000','https://www.cloudflare.com/cdn-cgi/trace'], capture_output=True, text=True).stdout.replace('\n',' | '))

def curl(url, rng, timeout=180):
    cmd = ['curl', '-sS', '-L', '--proxy', 'socks5h://127.0.0.1:40000', '-r', rng,
           '--max-time', str(timeout), '-o', '/dev/null', '-w',
           '%{http_code} %{size_download} %{speed_download}', url]
    t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True)
    return {'out': r.stdout.strip(), 'err': r.stderr.strip()[:120], 'secs': round(time.time()-t0,2)}


def download_parallel(url, size, n, timeout=180):
    chunk = (size + n - 1) // n
    def part(i):
        a = i * chunk
        b = min(size - 1, a + chunk - 1)
        if a > b: return None
        rr = curl(url, f'{a}-{b}', timeout=timeout)
        rr['i'] = i
        rr['range'] = f'{a}-{b}'
        return rr
    t = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=n) as ex:
        rs = [r for r in ex.map(part, range(n)) if r]
    wall = round(time.time() - t, 2)
    total = sum(int((r['out'].split() + ['0','0'])[1]) for r in rs)
    codes = {}
    for r in rs:
        code = (r['out'].split() + ['?'])[0]
        codes[code] = codes.get(code, 0) + 1
    bad = [(r['i'], r['out'], r['err']) for r in rs if r['out'].split()[0] != '206']
    print(f'PARALLEL n={n} chunk={chunk} wall={wall}s bytes={total} codes={codes} rate={total/1048576/wall:.1f}MB/s', flush=True)
    if bad: print('  bad:', bad[:12])


if requested:
    v = requested[0]
    u = v.get('url')
    size = int(v.get('filesize') or 0)
    if u and size:
        print('SIZE', size, flush=True)
        for n in (48, 96):
            download_parallel(u, size, n)
    if len(requested) > 1:
        a = requested[1]
        au, asz = a.get('url'), int(a.get('filesize') or 0)
        if au and asz:
            print('AUDIO SIZE', asz, flush=True)
            download_parallel(au, asz, 32)
