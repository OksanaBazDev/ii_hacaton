"""Чтение Jira/Confluence из закрытого контура (запускается внутри VPN-контейнера).

Переменные: JB (base url), JU, JP, ACTION, QUERY.
Печатает JSON в stdout.
"""
import base64
import json
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

base = os.environ["JB"].rstrip("/")
user = os.environ.get("JU", "")
password = os.environ.get("JP", "")
action = os.environ.get("ACTION", "jira_myself")
query = os.environ.get("QUERY", "")

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

token = base64.b64encode(f"{user}:{password}".encode()).decode()


def get(path: str):
    req = urllib.request.Request(base + path, headers={"Authorization": "Basic " + token, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8", "replace"))


try:
    if action == "jira_myself":
        status, data = get("/rest/api/2/myself")
        print(json.dumps({"status": status, "user": data.get("name"), "email": data.get("emailAddress"), "displayName": data.get("displayName")}, ensure_ascii=False))
    elif action == "jira_search":
        status, data = get("/rest/api/2/search?maxResults=5&jql=" + urllib.parse.quote(query))
        issues = [{"key": i.get("key"), "summary": (i.get("fields") or {}).get("summary"), "status": ((i.get("fields") or {}).get("status") or {}).get("name")} for i in data.get("issues", [])]
        print(json.dumps({"status": status, "total": data.get("total"), "issues": issues}, ensure_ascii=False))
    elif action == "confluence_search":
        status, data = get("/rest/api/content/search?limit=5&cql=" + urllib.parse.quote(query))
        pages = [{"id": p.get("id"), "title": p.get("title"), "type": p.get("type")} for p in data.get("results", [])]
        print(json.dumps({"status": status, "size": data.get("size"), "pages": pages}, ensure_ascii=False))
    elif action == "jira_projects":
        status, data = get("/rest/api/2/project")
        print(json.dumps({"status": status, "projects": [{"key": p.get("key"), "name": p.get("name")} for p in data]}, ensure_ascii=False))
    elif action == "jira_permissions":
        status, data = get("/rest/api/2/mypermissions?projectKey=" + urllib.parse.quote(query))
        perms = data.get("permissions") or {}
        print(json.dumps({"status": status, "create": (perms.get("CREATE_ISSUES") or {}).get("havePermission")}, ensure_ascii=False))
    elif action == "jira_close":
        issue_key = urllib.parse.quote(os.environ.get("ISSUE", ""))
        status, data = get(f"/rest/api/2/issue/{issue_key}/transitions")
        items = data.get("transitions") or []
        target = None
        for t in items:
            name = (t.get("name") or "").lower()
            if "закрыт" in name or "closed" in name or name in ("done", "готово"):
                target = t
                break
        if not target:
            print(json.dumps({"error": "нет перехода в закрытое состояние", "transitions": [t.get("name") for t in items]}, ensure_ascii=False))
        else:
            body = json.dumps({"transition": {"id": target["id"]}}).encode()
            req = urllib.request.Request(
                base + f"/rest/api/2/issue/{issue_key}/transitions",
                data=body,
                headers={"Authorization": "Basic " + token, "Accept": "application/json", "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
                resp.read()
            _, issue = get(f"/rest/api/2/issue/{issue_key}?fields=status,summary")
            print(json.dumps({"status": issue["fields"]["status"]["name"], "summary": issue["fields"]["summary"]}, ensure_ascii=False))
    elif action == "jira_delete":
        req = urllib.request.Request(
            base + "/rest/api/2/issue/" + urllib.parse.quote(os.environ.get("ISSUE", "")),
            headers={"Authorization": "Basic " + token, "Accept": "application/json"},
            method="DELETE",
        )
        with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
            print(json.dumps({"status": resp.status}, ensure_ascii=False))
    elif action == "jira_create":
        payload = {
            "fields": {
                "project": {"key": os.environ.get("PROJECT", "")},
                "summary": os.environ.get("SUMMARY", ""),
                "description": os.environ.get("DESCRIPTION", ""),
                "issuetype": {"name": os.environ.get("ISSUETYPE", "Task")},
            }
        }
        req = urllib.request.Request(
            base + "/rest/api/2/issue",
            data=json.dumps(payload).encode(),
            headers={"Authorization": "Basic " + token, "Accept": "application/json", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
            print(json.dumps({"status": resp.status, "key": data.get("key"), "url": base + "/browse/" + str(data.get("key"))}, ensure_ascii=False))
    else:
        print(json.dumps({"error": f"неизвестное действие: {action}"}))
except urllib.error.HTTPError as exc:
    print(json.dumps({"error": f"HTTP {exc.code}", "body": exc.read(300).decode("utf-8", "replace")}, ensure_ascii=False))
except Exception as exc:  # noqa: BLE001
    print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
    sys.exit(0)
