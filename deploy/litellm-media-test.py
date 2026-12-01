# Checks which OpenRouter media models LiteLLM can carry. Changes nothing.
# Run inside the LiteLLM container with OPENROUTER_API_KEY set (see deploy instructions).
import importlib.metadata as md, os, requests, litellm

print("LiteLLM versiyası:", md.version("litellm"))
print("Baza qoşulub:", bool(os.environ.get("DATABASE_URL")))
H = {"Authorization": "Bearer " + os.environ["OPENROUTER_API_KEY"]}


def ids(kind):
    try:
        r = requests.get("https://openrouter.ai/api/v1/models", params={"output_modalities": kind}, headers=H, timeout=30).json()
        return [m["id"] for m in r.get("data", [])]
    except Exception as e:
        return [f"siyahı alınmadı: {e}"]


music = [m for m in ids("audio") if "lyria" in m]
video = ids("video")[:3]
print("Lyria modelləri:", music)
print("Video modelləri (ilk 3):", video)


def test(name, fn):
    try:
        print("OK  ", name, "|", fn())
    except Exception as e:
        print("XƏTA", name, "|", str(e).splitlines()[0][:220] if str(e) else type(e).__name__)


for m in ["recraft/recraft-v4.1-flash-v2", "black-forest-labs/flux-3-image-klein",
          "black-forest-labs/flux.2-klein-4b", "bytedance-seed/seedream-5-0-flash"]:
    def f(m=m):
        r = litellm.image_generation(model="openrouter/" + m, prompt="a red apple on a white table", n=1)
        ok = bool(r.data and (r.data[0].b64_json or r.data[0].url))
        return f"şəkil gəldi={ok}, xərc={r._hidden_params.get('response_cost')}"
    test("ŞƏKİL " + m, f)


def tts():
    r = litellm.speech(model="openrouter/elevenlabs/eleven-v4-turbo", input="Hello, this is a test.", voice="alloy")
    return f"səs baytları={len(r.content)}"


test("SƏS elevenlabs/eleven-v4-turbo", tts)

if music:
    def mus():
        s = litellm.completion(model="openrouter/" + music[0], stream=True, modalities=["text", "audio"],
                               audio={"format": "mp3"},
                               messages=[{"role": "user", "content": "10 second calm piano, instrumental"}])
        n = 0
        for ch in s:
            a = getattr(ch.choices[0].delta, "audio", None) if ch.choices else None
            if a:
                n += len(a.get("data", "") if isinstance(a, dict) else getattr(a, "data", "") or "")
        return f"audio məlumatı (simvol)={n}"
    test("MUSİQİ " + music[0], mus)


def vid():
    if not hasattr(litellm, "video_generation"):
        return "bu versiyada video funksiyası yoxdur"
    litellm.video_generation(model="openrouter/" + (video[0] if video else "x"), prompt="test", seconds="4")
    return "qəbul etdi"


test("VİDEO openrouter", vid)
print("TEST BİTDİ")
