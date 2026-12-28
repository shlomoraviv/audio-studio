import json, subprocess, time, concurrent.futures, sys

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
d = json.load(open('live.json', encoding='utf-8'))
requested = d.get('requested_formats') or ([d] if d.get('url') else [])
for i, f in enumerate(requested):
    print('SELECTED', i, f.get('format_id'), f.get('ext'), f.get('protocol'),
          f.get('filesize') or f.get('filesize_approx'),
          'fragments', len(f.get('fragments') or []))
    open(f'url{i}.txt', 'w').write(f.get('url') or '')

print('WARP:', subprocess.run(['curl','-s','-m','10','-x','socks5h://127.0.0.1:40000','https://www.cloudflare.com/cdn-cgi/trace'], capture_output=True, text=True).stdout.replace('\n',' | '))

def curl(url, rng, timeout=120):
    cmd = ['curl', '-sS', '-L', '--proxy', 'socks5h://127.0.0.1:40000', '-r', rng,
           '--max-time', str(timeout), '-o', '/dev/null', '-w',
           '%{http_code} %{size_download} %{speed_download}', url]
    t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True)
    return {'out': r.stdout.strip(), 'err': r.stderr.strip()[:120], 'secs': round(time.time()-t0,2)}

if requested:
    u = requested[0].get('url')
    size = int(requested[0].get('filesize') or 0)
    if u and size:
        print('SIZE', size, flush=True)
        r = curl(u, f'0-{min(size-1, 40*1024*1024-1)}', timeout=45)
        print('SINGLE 40MB:', r, flush=True)

        N = 16
        chunk = (size + N - 1) // N
        def part(i):
            a = i * chunk
            b = min(size - 1, a + chunk - 1)
            if a > b: return None
            rr = curl(u, f'{a}-{b}', timeout=120)
            rr['i'] = i
            rr['range'] = f'{a}-{b}'
            return rr
        t = time.time()
        with concurrent.futures.ThreadPoolExecutor(max_workers=N) as ex:
            rs = [r for r in ex.map(part, range(N)) if r]
        wall = round(time.time() - t, 2)
        total = sum(int((r['out'].split() + ['0','0'])[1]) for r in rs)
        codes = {}
        for r in rs:
            code = (r['out'].split() + ['?'])[0]
            codes[code] = codes.get(code, 0) + 1
        print('PARALLEL', N, 'chunks total secs', wall, 'bytes', total, 'codes', codes, 'rate_MBps', round(total/1048576/wall,1), flush=True)
        for r in rs:
            print('  ', r['i'], r['range'], r['out'], 'secs', r['secs'], r['err'])
