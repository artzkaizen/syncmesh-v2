"""Bounded public documentation crawl; stdlib only. Never sends credentials.

Run: python3 research/syncmesh-audit-2026-10-04/crawl.py
Raw responses and extracted text live outside the repository in /tmp/syncmesh-audit-web.
The manifest records retrieval status, content hashes, links, and local cache paths.
"""
import concurrent.futures
import hashlib
import json
import pathlib
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser

ROOT = pathlib.Path(__file__).parent
CACHE = pathlib.Path('/tmp/syncmesh-audit-web')
CACHE.mkdir(exist_ok=True)
SEEDS = [
    'https://jazz.tools/docs/auth/authentication',
    'https://zero.rocicorp.dev/',
    'https://electric.ax/sync/',
    'https://docs.ditto.live/home/introduction',
    'https://livestore.dev/',
    'https://docs.livestore.dev/',
    'https://jazz.tools/docs/',
    'https://www.ditto.com/platform/edge-sync',
    'https://powersync.com/',
    'https://docs.powersync.com/',
    'https://www.instantdb.com/product/auth',
    'https://www.instantdb.com/docs',
]
HOSTS = {urllib.parse.urlsplit(u).netloc for u in SEEDS}
HOSTS.update(['electric-sql.com', 'docs.ditto.live', 'jazz.tools', 'www.powersync.com'])
TOPICS = re.compile(r'auth|permission|security|conflict|sync|schema|migrat|mutat|query|queries|offline|transact|consisten|durab|storage|encrypt|replic|limit|deploy|architecture|event|error|delet|blob|file|presence|react|token|client|server|session|index|checkpoint|backup|recover|causal|subscribe|subscription|concept|reference|guide|write|read|model|peer|mesh|connect|faq|discussion|production|scale', re.I)

class Page(HTMLParser):
    def __init__(self):
        super().__init__(); self.links = []; self.text = []; self.skip = 0
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ('script', 'style', 'svg'): self.skip += 1
        if tag == 'a' and attrs.get('href'): self.links.append(attrs['href'])
        if tag in ('p', 'div', 'h1', 'h2', 'h3', 'li', 'pre', 'tr', 'br'): self.text.append('\n')
    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'svg') and self.skip: self.skip -= 1
    def handle_data(self, data):
        if not self.skip: self.text.append(data)

def canonical(base, href):
    u = urllib.parse.urlsplit(urllib.parse.urljoin(base, href))
    if u.scheme not in ('http', 'https'): return None
    return urllib.parse.urlunsplit((u.scheme, u.netloc, u.path.rstrip('/') or '/', '', ''))

def fetch(url):
    key = hashlib.sha256(url.encode()).hexdigest()[:20]
    record = {'url': url, 'retrieved_utc': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
    try:
        req = urllib.request.Request(url, headers={'User-Agent':'SyncMesh-Architecture-Research/1.0 (public documentation audit)', 'Accept':'text/html,application/xml,text/plain'})
        with urllib.request.urlopen(req, timeout=25) as response:
            data = response.read(3_000_000)
            record.update(status=response.status, final_url=response.url, content_type=response.headers.get('Content-Type',''))
        raw = data.decode('utf-8', errors='replace')
        parser = Page(); parser.feed(raw)
        markdown = 'text/markdown' in record['content_type'] or raw.startswith('# ')
        body = raw if markdown else re.sub(r'\n[ \t]*\n+', '\n\n', ''.join(parser.text))
        links = [canonical(record['final_url'], l) for l in parser.links]
        if markdown:
            links += [canonical(record['final_url'], l) for l in re.findall(r'\]\(([^\s)]+)', raw)]
        if 'xml' in record['content_type']:
            links += re.findall(r'<loc>(.*?)</loc>', raw)
        record.update(sha256=hashlib.sha256(data).hexdigest(), bytes=len(data), text_chars=len(body), links=sorted(set(l for l in links if l)))
        (CACHE / (key+'.html')).write_text(raw)
        (CACHE / (key+'.txt')).write_text(body)
        record['text_file'] = str(CACHE / (key+'.txt'))
    except Exception as exc:
        record.update(status=getattr(exc, 'code', 0), error=str(exc), links=[])
    return record

def eligible(url):
    u = urllib.parse.urlsplit(url)
    if u.netloc not in HOSTS: return False
    if re.search(r'\.(png|jpg|svg|zip|pdf|js|css|woff|mp4)$', u.path): return False
    if re.search(r'/(_next|login|signup|sign-up|pricing|careers|contact|legal|terms|privacy|cdn-cgi|ja|de|fr|es)/', u.path): return False
    return '/docs' in u.path or u.netloc.startswith('docs.') or '/reference' in u.path or bool(TOPICS.search(u.path))

def main():
    manifest = ROOT / 'evidence' / 'web-manifest.json'
    previous = json.loads(manifest.read_text()) if manifest.exists() else []
    for r in previous:
        if 'text_file' not in r: continue
        raw = pathlib.Path(r['text_file']).with_suffix('.html').read_text()
        if raw.startswith('# ') or 'text/markdown' in r.get('content_type',''):
            pathlib.Path(r['text_file']).write_text(raw)
            r['links'] = sorted(set(r['links'] + [canonical(r['final_url'], l) for l in re.findall(r'\]\(([^\s)]+)', raw) if canonical(r['final_url'], l)]))
    records = {r['url']:r for r in previous}
    pending = list(SEEDS)
    for host in sorted(HOSTS): pending.extend(['https://'+host+'/robots.txt', 'https://'+host+'/sitemap.xml'])
    for r in previous: pending.extend(l for l in r['links'] if eligible(l))
    visited = set(records)
    counts = {}
    for u in visited: counts[urllib.parse.urlsplit(u).netloc] = counts.get(urllib.parse.urlsplit(u).netloc,0)+1
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        while pending and len(records) < 1100:
            batch=[]
            pending.sort(key=lambda u: (0 if '/docs' in u or urllib.parse.urlsplit(u).netloc.startswith('docs.') else 1, len(urllib.parse.urlsplit(u).path)))
            while pending and len(batch)<16:
                u=canonical(pending[0],pending.pop(0))
                if not u or u in visited: continue
                host=urllib.parse.urlsplit(u).netloc
                if counts.get(host,0)>=120: continue
                visited.add(u); counts[host]=counts.get(host,0)+1; batch.append(u)
            for r in pool.map(fetch,batch):
                records[r['url']]=r
                pending.extend(l for l in r['links'] if eligible(l) and l not in visited)
            manifest.write_text(json.dumps(list(records.values()),indent=2))
            print(json.dumps({'fetched':len(records),'pending':len(set(pending)), 'by_host':counts}),flush=True)
            time.sleep(.2)
    print('Finished',len(records),flush=True)

if __name__ == '__main__': main()
