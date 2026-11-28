import base64
import json
import os
import ssl
import urllib.error
import urllib.request

user = os.environ.get("JU", "")
password = os.environ.get("JP", "")
base = os.environ.get("JB", "https://jira.moscow.alfaintra.net").rstrip("/")

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

token = base64.b64encode(f"{user}:{password}".encode()).decode()
req = urllib.request.Request(
    base + "/rest/api/2/myself",
    headers={"Authorization": "Basic " + token, "Accept": "application/json"},
)
try:
    with urllib.request.urlopen(req, timeout=25, context=ctx) as resp:
        body = resp.read(600).decode("utf-8", "replace")
        print("status", resp.status)
        try:
            data = json.loads(body)
            print("user", data.get("name"), "displayName", data.get("displayName"))
        except Exception:
            print(body[:300])
except urllib.error.HTTPError as exc:
    print("http", exc.code, exc.read(300).decode("utf-8", "replace"))
except Exception as exc:
    print("error", type(exc).__name__, exc)
