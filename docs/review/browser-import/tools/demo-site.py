import http.server, sys, urllib.parse
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        c = self.headers.get('Cookie', '')
        name = next((urllib.parse.unquote(p.split('=',1)[1]) for p in c.split('; ') if p.startswith('demo_session=')), None)
        body = (f"<h1 style='font-family:sans-serif'>Demo account</h1><p style='font-family:sans-serif;font-size:20px'>{'Signed in as <b>'+name+'</b>' if name else 'Signed out. <a href=#>Sign in</a>'}</p>").encode()
        self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
