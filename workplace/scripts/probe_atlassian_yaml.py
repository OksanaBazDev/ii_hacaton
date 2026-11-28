"""Проверка Atlassian по yaml-конфигу gitfluence: baseUrl/username/password."""
import base64
import json
import re
import ssl
import sys
import urllib.error
import urllib.request

path = sys.argv[1]
endpoint = sys.argv[2] if len(sys.argv) > 2 else "/rest/api/2/myself"

text = open(path, encoding="utf-8").read()
base = re.search(r'baseUrl:\s*"?([^"\n]+)"?', text).group(1).strip()
user = re.search(r'username:\s*"?([^"\n]+)"?', text).group(1).strip()
password = re.search(r'password:\s*"?([^"\n]+)"?', text).group(1).strip()

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE
token = base64.b64encode(f"{user}:{password}".encode()).decode()
req = urllib.request.Request(base.rstrip("/") + endpoint, headers={"Authorization": "Basic " + token, "Accept": "application/json"})
try:
    with urllib.request.urlopen(req, timeout=25, context=ctx) as resp:
        body = resp.read(300).decode("utf-8", "replace")
        print(f"{base} -> {resp.status} {body[:200]}")
except urllib.error.HTTPError as exc:
    print(f"{base} -> HTTP {exc.code} {exc.read(200).decode('utf-8', 'replace')}")
except Exception as exc:
    print(f"{base} -> error {type(exc).__name__}: {exc}")
