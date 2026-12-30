#!/usr/bin/env python3
"""Bridge for 2014/2015 Samsung TVs (H/J series) that use the encrypted
PIN-paired remote protocol. Uses the samsungtvws[encrypted] library.

Protocol: one JSON object per line on stdin, one JSON reply per line on stdout.
  {"id":1,"op":"pair_start","host":"..."}
  {"id":2,"op":"pair_pin","host":"...","pin":"1234"} -> {"token":..,"session_id":..}
  {"id":3,"op":"key","host":"...","token":..,"session_id":..,"key":"KEY_VOLUP"}
"""
import asyncio
import json
import sys

try:
    import aiohttp
    from samsungtvws.encrypted.authenticator import SamsungTVEncryptedWSAsyncAuthenticator
    from samsungtvws.encrypted.remote import SamsungTVEncryptedWSAsyncRemote, SendEncryptedRemoteKey
    IMPORT_ERROR = None
except Exception as e:  # pragma: no cover
    IMPORT_ERROR = str(e)

state = {"session": None, "auth": {}, "remotes": {}}


async def session():
    if state["session"] is None or state["session"].closed:
        state["session"] = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15))
    return state["session"]


async def get_remote(host, token, session_id):
    key = (host, token, str(session_id))
    r = state["remotes"].get(key)
    if r is None:
        r = SamsungTVEncryptedWSAsyncRemote(host=host, web_session=await session(),
                                            token=token, session_id=str(session_id))
        await r.start_listening()
        state["remotes"][key] = r
    return r


async def handle(req):
    if IMPORT_ERROR:
        raise RuntimeError("samsungtvws[encrypted] is not installed: " + IMPORT_ERROR)
    op, host = req.get("op"), req.get("host")
    if op == "pair_start":
        auth = SamsungTVEncryptedWSAsyncAuthenticator(host, web_session=await session())
        await auth.start_pairing()
        state["auth"][host] = auth
        return {"started": True}
    if op == "pair_pin":
        auth = state["auth"].get(host)
        if auth is None:
            raise RuntimeError("Start pairing first")
        token = await auth.try_pin(str(req["pin"]))
        if not token:
            raise RuntimeError("PIN was not accepted")
        session_id = await auth.get_session_id_and_close()
        state["auth"].pop(host, None)
        return {"token": token, "session_id": str(session_id)}
    if op == "key":
        keys = req["key"] if isinstance(req["key"], list) else [req["key"]]
        for attempt in (1, 2):
            try:
                r = await get_remote(host, req["token"], req["session_id"])
                await r.send_commands([SendEncryptedRemoteKey.click(k) for k in keys])
                return {"ok": True}
            except Exception:
                # drop stale connection and retry once
                for k, v in list(state["remotes"].items()):
                    if k[0] == host:
                        try:
                            await v.close()
                        except Exception:
                            pass
                        state["remotes"].pop(k, None)
                if attempt == 2:
                    raise
    if op == "ping":
        return {"pong": True, "lib": IMPORT_ERROR is None}
    raise RuntimeError("unknown op " + str(op))


async def main():
    tasks = set()  # keep a reference so running requests are not garbage-collected
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    while True:
        line = await reader.readline()
        if not line:
            break
        try:
            req = json.loads(line)
        except Exception:
            continue

        async def run(req=req):
            try:
                res = await asyncio.wait_for(handle(req), timeout=40)
                out = {"id": req.get("id"), "ok": True, "result": res}
            except Exception as e:
                out = {"id": req.get("id"), "ok": False, "error": str(e) or e.__class__.__name__}
            sys.stdout.write(json.dumps(out) + "\n")
            sys.stdout.flush()

        task = asyncio.create_task(run())
        tasks.add(task)
        task.add_done_callback(tasks.discard)


if __name__ == "__main__":
    asyncio.run(main())
