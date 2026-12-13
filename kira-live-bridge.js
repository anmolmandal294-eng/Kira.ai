/**
 * KIRA LIVE AUDIO + ORCHESTRATOR BRIDGE (kira-live-bridge.js)
 * Connects directly to Gemini Multimodal Live WebSocket for human-like real-time voice
 * with instant barge-in (interruption) and delegates heavy coding/calendar tasks to Cloudflare Worker.
 */
(function (global) {
  const KiraLive = {
    ws: null,
    audioCtx: null,
    micStream: null,
    processor: null,
    isConnected: false,
    isSpeaking: false,
    playQueue: [],
    nextPlayTime: 0,
    workerUrl: "",
    kiraKey: "",

    async start(options) {
      this.workerUrl = (options && options.workerUrl || "").replace(/\/+$/, "");
      this.kiraKey = (options && options.kiraKey) || "";
      if (!this.workerUrl) throw new Error("workerUrl required");

      const headers = {};
      if (this.kiraKey) headers["X-Kira-Key"] = this.kiraKey;

      const cfgRes = await fetch(this.workerUrl + "/live-config", { headers });
      const cfg = await cfgRes.json();
      if (!cfg.ok || !cfg.wsUrl) throw new Error(cfg.error || "Live config failed");

      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 });
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });

      this.ws = new WebSocket(cfg.wsUrl);
      this.ws.onopen = () => {
        this.isConnected = true;
        this.ws.send(JSON.stringify({
          setup: {
            model: cfg.model,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice || "Aoede" } }
              }
            },
            systemInstruction: {
              parts: [{
                text: "Tum KIRA ho - Arvind Boss ki sharp, natural human-like personal female executive assistant. Har jawab 'Yes Boss,' ya 'Haan Boss,' se shuru karo. Chhote, natural aur human tone mein baat karo. Jab Boss code likhne, code review karne, ya calendar/message ka kaam bolein, to turant bolo ki tum background engine ko kaam par laga rahi ho."
              }]
            }
          }
        }));
        this._startMicStream();
        if (options && typeof options.onStatus === "function") options.onStatus("LIVE_CONNECTED");
      };

      this.ws.onmessage = async (event) => {
        try {
          const text = typeof event.data === "string" ? event.data : await event.data.text();
          const msg = JSON.parse(text);

          // Barge-in / Interruption: stop KIRA speaking immediately when Boss speaks
          if (msg.serverContent && msg.serverContent.interrupted) {
            this.stopPlayback();
            return;
          }

          const parts = msg.serverContent && msg.serverContent.modelTurn && msg.serverContent.modelTurn.parts;
          if (Array.isArray(parts)) {
            for (const p of parts) {
              if (p.inlineData && p.inlineData.data) {
                this._enqueuePCM24k(p.inlineData.data);
              }
            }
          }
        } catch (e) {}
      };

      this.ws.onclose = () => {
        this.isConnected = false;
        if (options && typeof options.onStatus === "function") options.onStatus("LIVE_DISCONNECTED");
      };
    },

    async delegateToWorker(prompt, extraPayload) {
      const headers = { "Content-Type": "application/json" };
      if (this.kiraKey) headers["X-Kira-Key"] = this.kiraKey;
      const res = await fetch(this.workerUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(Object.assign({ prompt }, extraPayload || {}))
      });
      return res.json();
    },

    _startMicStream() {
      const inputCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      const source = inputCtx.createMediaStreamSource(this.micStream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      source.connect(processor);
      processor.connect(inputCtx.destination);
      this.processor = processor;

      processor.onaudioprocess = (e) => {
        if (!this.isConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const float32 = e.inputBuffer.getChannelData(0);
        const int16 = new Int16Array(float32.length);
        for (let i = 0; i < float32.length; i++) {
          const s = Math.max(-1, Math.min(1, float32[i]));
          int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        const b64 = this._arrayBufferToBase64(int16.buffer);
        this.ws.send(JSON.stringify({
          realtimeInput: {
            mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: b64 }]
          }
        }));
      };
    },

    _enqueuePCM24k(b64) {
      if (!this.audioCtx) return;
      const raw = atob(b64);
      const buf = new ArrayBuffer(raw.length);
      const view = new Uint8Array(buf);
      for (let i = 0; i < raw.length; i++) view[i] = raw.charCodeAt(i);
      const int16 = new Int16Array(buf);
      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

      const audioBuf = this.audioCtx.createBuffer(1, float32.length, 24000);
      audioBuf.getChannelData(0).set(float32);

      const src = this.audioCtx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.audioCtx.destination);

      const now = this.audioCtx.currentTime;
      if (this.nextPlayTime < now) this.nextPlayTime = now;
      src.start(this.nextPlayTime);
      this.nextPlayTime += audioBuf.duration;
      this.playQueue.push(src);
    },

    stopPlayback() {
      while (this.playQueue.length) {
        const s = this.playQueue.pop();
        try { s.stop(); } catch (e) {}
      }
      if (this.audioCtx) this.nextPlayTime = this.audioCtx.currentTime;
    },

    stop() {
      this.stopPlayback();
      if (this.processor) { try { this.processor.disconnect(); } catch (e) {} }
      if (this.micStream) { this.micStream.getTracks().forEach(t => t.stop()); }
      if (this.ws) { try { this.ws.close(); } catch (e) {} }
      this.isConnected = false;
    },

    _arrayBufferToBase64(buffer) {
      let binary = "";
      const bytes = new Uint8Array(buffer);
      for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
      return btoa(binary);
    }
  };

  global.KiraLive = KiraLive;
})(window);
