import json
import os
import sys
from pathlib import Path

import httpx
from dotenv import load_dotenv

os.environ['NO_PROXY'] = 'localhost,127.0.0.1'
os.environ['no_proxy'] = 'localhost,127.0.0.1'

root = Path(r'C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\vendor\avatar-demo')
load_dotenv(root / '.env')
key = os.getenv('FISH_API_KEY', '')
model = os.getenv('FISH_MODEL', 's2.1-pro-free')
ref = os.getenv('FISH_REFERENCE_ID', '')
print('key set:', bool(key), 'model:', model, 'ref:', ref[:8] + '…')
payload = {
    'text': 'Проверка связи',
    'reference_id': ref,
    'format': 'wav',
    'mp3_bitrate': 128,
    'normalize': True,
}
try:
    with httpx.Client(timeout=60) as client:
        res = client.post('https://api.fish.audio/v1/tts', json=payload, headers={
            'Authorization': f'Bearer {key}', 'model': model, 'Content-Type': 'application/json',
        })
        print('status:', res.status_code, 'bytes:', len(res.content), 'ctype:', res.headers.get('content-type'))
        if res.status_code >= 400:
            print('body:', res.text[:500])
        else:
            out = root / 'data' / 'media' / 'fish_probe.wav'
            out.write_bytes(res.content)
            print('saved:', out, out.stat().st_size)
except Exception as exc:
    print('error:', type(exc).__name__, str(exc)[:300])
