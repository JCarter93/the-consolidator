/*
 * brawtrim - a tiny CLI around the Blackmagic RAW SDK, matching r3dtrim's
 * interface so the panel can drive either the same way it drives ffmpeg.
 *
 * Copyright (c) 2026 Zona Creative Ltd. All rights reserved.
 *
 *   brawtrim info <clip.braw>
 *   brawtrim trim <clip.braw> <outputFile.braw> <startFrame> <frameCount>
 *
 * WHY A TRIM IS POSSIBLE
 * IBlackmagicRawClip::CreateJobTrim() writes a new .braw covering a frame
 * range. It carries the original compressed frames over rather than
 * re-encoding, so it is lossless in the same sense as an ffmpeg stream copy.
 *
 * Unlike RED's CreateTrimFrom, which takes a destination FOLDER and names the
 * output itself, this takes a full output file path.
 *
 * LICENCE NOTE
 * Blackmagic's SDK licence restricts distributing the SDK itself (API
 * Libraries, headers, docs, sample code). It carries no equivalent of RED's
 * prohibition on disclosing header information, so this file - our own code
 * calling a documented public API - is publishable. The framework binary is
 * not; users install the SDK themselves.
 */
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <libgen.h>
#include <unistd.h>
#include <mach-o/dyld.h>
#include <CoreFoundation/CoreFoundation.h>

#include "BlackmagicRawAPI.h"

static std::string jsonEscape(const std::string &in) {
    std::string out;
    for (size_t i = 0; i < in.size(); ++i) {
        char c = in[i];
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            default:
                if ((unsigned char)c < 0x20) { char b[8]; snprintf(b, sizeof(b), "\\u%04x", c); out += b; }
                else { out += c; }
        }
    }
    return out;
}

static void fail(const std::string &msg) {
    printf("{\"ok\":false,\"error\":\"%s\"}\n", jsonEscape(msg).c_str());
}

static std::string cfToStd(CFStringRef s) {
    if (!s) { return ""; }
    char buf[1024];
    if (CFStringGetCString(s, buf, sizeof(buf), kCFStringEncodingUTF8)) { return std::string(buf); }
    return "";
}

/* Where the BlackmagicRawAPI.framework lives: $BRAW_LIBS, else beside us. */
static std::string libraryFolder() {
    const char *env = getenv("BRAW_LIBS");
    if (env && *env) { return std::string(env); }
    char buf[4096];
    uint32_t size = sizeof(buf);
    if (_NSGetExecutablePath(buf, &size) != 0) { return "."; }
    char real[4096];
    if (!realpath(buf, real)) { return "."; }
    return std::string(dirname(real));
}

/*
 * The trim is asynchronous: Submit() returns immediately and TrimComplete
 * arrives on the callback. This is how main() knows when to stop waiting.
 */
class TrimCallback : public IBlackmagicRawCallback {
public:
    volatile bool finished;
    volatile bool ok;
    HRESULT result;

    TrimCallback() : finished(false), ok(false), result(S_OK), refCount(1) {}

    virtual void TrimProgress(IBlackmagicRawJob*, float progress) {
        // Progress on stderr so stdout stays parseable JSON.
        fprintf(stderr, "progress %.1f%%\n", progress * 100.0f);
    }
    virtual void TrimComplete(IBlackmagicRawJob*, HRESULT res) {
        result = res;
        ok = (res == S_OK);
        finished = true;
    }

    // Unused for a trim, but the interface is pure virtual throughout.
    virtual void ReadComplete(IBlackmagicRawJob*, HRESULT, IBlackmagicRawFrame*) {}
    virtual void DecodeComplete(IBlackmagicRawJob*, HRESULT) {}
    virtual void ProcessComplete(IBlackmagicRawJob*, HRESULT, IBlackmagicRawProcessedImage*) {}
    virtual void SidecarMetadataParseWarning(IBlackmagicRawClip*, CFStringRef, uint32_t, CFStringRef) {}
    virtual void SidecarMetadataParseError(IBlackmagicRawClip*, CFStringRef, uint32_t, CFStringRef) {}
    virtual void PreparePipelineComplete(void*, HRESULT) {}

    virtual HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, LPVOID*) { return E_NOTIMPL; }
    virtual ULONG STDMETHODCALLTYPE AddRef(void) { return ++refCount; }
    virtual ULONG STDMETHODCALLTYPE Release(void) {
        ULONG c = --refCount;
        return c;
    }
private:
    ULONG refCount;
};

struct Ctx {
    IBlackmagicRawFactory *factory;
    IBlackmagicRaw *codec;
    IBlackmagicRawClip *clip;
    Ctx() : factory(NULL), codec(NULL), clip(NULL) {}
    ~Ctx() {
        if (clip)    { clip->Release(); }
        if (codec)   { codec->Release(); }
        if (factory) { factory->Release(); }
    }
};

static bool openClip(Ctx &ctx, const char *path, std::string &err) {
    const std::string libs = libraryFolder();
    CFStringRef libsRef = CFStringCreateWithCString(NULL, libs.c_str(), kCFStringEncodingUTF8);
    ctx.factory = CreateBlackmagicRawFactoryInstanceFromPath(libsRef);
    CFRelease(libsRef);

    if (!ctx.factory) {
        err = "could not create the Blackmagic RAW factory - is BlackmagicRawAPI.framework "
              "next to this binary? (looked in: " + libs + ", override with BRAW_LIBS)";
        return false;
    }
    if (ctx.factory->CreateCodec(&ctx.codec) != S_OK || !ctx.codec) {
        err = "could not create the codec";
        return false;
    }

    CFStringRef pathRef = CFStringCreateWithCString(NULL, path, kCFStringEncodingUTF8);
    HRESULT hr = ctx.codec->OpenClip(pathRef, &ctx.clip);
    CFRelease(pathRef);

    if (hr != S_OK || !ctx.clip) {
        err = std::string("could not open clip: ") + path;
        return false;
    }
    return true;
}

static int cmdInfo(const char *path) {
    Ctx ctx;
    std::string err;
    if (!openClip(ctx, path, err)) { fail(err); return 1; }

    uint64_t frameCount = 0;
    float frameRate = 0.0f;
    uint32_t width = 0, height = 0;
    ctx.clip->GetFrameCount(&frameCount);
    ctx.clip->GetFrameRate(&frameRate);
    ctx.clip->GetWidth(&width);
    ctx.clip->GetHeight(&height);

    CFStringRef tc = NULL;
    std::string timecode;
    if (ctx.clip->GetTimecodeForFrame(0, &tc) == S_OK && tc) {
        timecode = cfToStd(tc);
        CFRelease(tc);
    }

    printf("{\"ok\":true,\"format\":\"braw\",\"frames\":%llu,\"fps\":%.6f,"
           "\"width\":%u,\"height\":%u,\"startTimecode\":\"%s\"}\n",
           (unsigned long long)frameCount, (double)frameRate, width, height,
           jsonEscape(timecode).c_str());
    return 0;
}

static int cmdTrim(const char *path, const char *outFile,
                   uint64_t startFrame, uint64_t frameCount) {
    Ctx ctx;
    std::string err;
    if (!openClip(ctx, path, err)) { fail(err); return 1; }

    uint64_t total = 0;
    ctx.clip->GetFrameCount(&total);
    if (startFrame >= total) { fail("start frame is past the end of the clip"); return 1; }
    if (startFrame + frameCount > total) { frameCount = total - startFrame; }
    if (frameCount == 0) { fail("nothing to keep"); return 1; }

    TrimCallback callback;
    if (ctx.codec->SetCallback(&callback) != S_OK) {
        fail("could not set the SDK callback");
        return 1;
    }

    CFStringRef outRef = CFStringCreateWithCString(NULL, outFile, kCFStringEncodingUTF8);
    IBlackmagicRawJob *job = NULL;
    HRESULT hr = ctx.clip->CreateJobTrim(outRef, startFrame, frameCount, NULL, NULL, &job);
    CFRelease(outRef);

    if (hr != S_OK || !job) { fail("CreateJobTrim was refused by the SDK"); return 1; }

    if (job->Submit() != S_OK) {
        job->Release();
        fail("could not submit the trim job");
        return 1;
    }

    while (!callback.finished) { usleep(20000); }
    job->Release();

    if (!callback.ok) {
        char buf[64];
        snprintf(buf, sizeof(buf), "0x%08x", (unsigned)callback.result);
        fail(std::string("trim failed (HRESULT ") + buf + ")");
        return 1;
    }

    CFStringRef tc = NULL;
    std::string startTc;
    if (ctx.clip->GetTimecodeForFrame(startFrame, &tc) == S_OK && tc) {
        startTc = cfToStd(tc);
        CFRelease(tc);
    }

    printf("{\"ok\":true,\"framesWritten\":%llu,\"startFrame\":%llu,"
           "\"sourceStartTimecode\":\"%s\",\"outputPath\":\"%s\"}\n",
           (unsigned long long)frameCount, (unsigned long long)startFrame,
           jsonEscape(startTc).c_str(), jsonEscape(outFile).c_str());
    return 0;
}

static void usage() {
    fprintf(stderr,
        "brawtrim - Blackmagic RAW metadata and lossless trim\n\n"
        "  brawtrim info <clip.braw>\n"
        "  brawtrim trim <clip.braw> <output.braw> <startFrame> <frameCount>\n\n"
        "Frame numbers are 0-based. Output is JSON on stdout.\n");
}

int main(int argc, char **argv) {
    if (argc < 3) { usage(); return 2; }
    const std::string cmd = argv[1];

    if (cmd == "info" && argc == 3) {
        return cmdInfo(argv[2]);
    }
    if (cmd == "trim" && argc == 6) {
        return cmdTrim(argv[2], argv[3],
                       strtoull(argv[4], NULL, 10),
                       strtoull(argv[5], NULL, 10));
    }
    usage();
    return 2;
}
