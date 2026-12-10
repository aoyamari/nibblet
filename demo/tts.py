"""Step 2: one narration file per scene with edge-tts, plus its word timings for the subtitles.

Reads build/scenes.json (written by timeline.mjs --scenes) and writes build/audio/<id>.mp3 and <id>.words.json.
Usage: .venv/bin/python tts.py <voice> <rate>
"""
import asyncio
import json
import pathlib
import sys

import edge_tts

BUILD = pathlib.Path(__file__).parent / "build"


async def speak(text, voice, rate, mp3, words_json):
    for attempt in range(4):
        words = []
        try:
            com = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
            with open(mp3, "wb") as f:
                async for ch in com.stream():
                    if ch["type"] == "audio":
                        f.write(ch["data"])
                    elif ch["type"] == "WordBoundary":
                        # offset and duration come in 100 ns ticks
                        words.append({"text": ch["text"], "start": ch["offset"] / 1e7, "end": (ch["offset"] + ch["duration"]) / 1e7})
            words_json.write_text(json.dumps(words))
            return len(words)
        except Exception as e:  # the service drops a connection now and then: retry with a pause
            print(f"  retry {attempt + 1} for {mp3.name}: {type(e).__name__}", flush=True)
            await asyncio.sleep(3 * (attempt + 1))
    raise SystemExit(f"edge-tts failed for {mp3.name}")


async def main():
    voice, rate = sys.argv[1], sys.argv[2]
    scenes = json.loads((BUILD / "scenes.json").read_text())
    out = BUILD / "audio"
    out.mkdir(parents=True, exist_ok=True)
    for s in scenes:
        n = await speak(s["spoken"], voice, rate, out / f"{s['id']}.mp3", out / f"{s['id']}.words.json")
        print(f"  {s['id']}: {n} words", flush=True)


asyncio.run(main())
