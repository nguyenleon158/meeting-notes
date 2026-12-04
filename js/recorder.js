/* ============================================
   MeetNote AI — Audio Recorder
   ============================================ */

const Recorder = {
  mediaRecorder: null,
  _persistAudio: false,
  audioStream: null,
  systemAudioStream: null,
  _mixedStream: null,
  _micSource: null,
  _systemSource: null,
  _mixDestination: null,
  analyserNode: null,
  audioContext: null,
  startTime: null,
  pausedDuration: 0,
  pauseStart: null,
  timerInterval: null,
  isRecording: false,
  isStarting: false,
  isPaused: false,
  hasSystemAudio: false,
  onTick: null,       // callback(seconds)
  onWaveform: null,   // callback(dataArray)
  onStop: null,       // callback(blob)
  onChunk: null,      // callback(blob) for realtime transcription
  onSystemAudioLost: null, // callback() when system audio share is stopped mid-recording
  _stopPromise: null,
  _resolveStop: null,
  _recordingStream: null,
  _recordingMimeType: '',
  _liveRecorder: null, // live-transcription-only encoder, created after a reconnect

  /**
   * Check if getDisplayMedia with audio is supported in this browser.
   */
  supportsSystemAudio() {
    return typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  },

  /**
   * Start recording.
   * @param {Object} [options]
   * @param {boolean} [options.captureSystemAudio=false] - Also capture system/tab audio via getDisplayMedia
   */
  async start(options = {}) {
    if (this.isRecording || this.isStarting) return false;
    this.isStarting = true;
    try {
      this.pausedDuration = 0;
      this.pauseStart = null;
      this._stopPromise = null;
      this._resolveStop = null;
      this.hasSystemAudio = false;
      this._liveRecorder = null;

      // 1. Optionally get the system audio stream FIRST.
      // getDisplayMedia() requires fresh transient user activation. Calling it
      // after `await getUserMedia()` consumes/expires that activation, so Chrome
      // rejects it with InvalidStateError and system audio is silently lost.
      // Acquiring the screen share before touching the mic keeps the user
      // gesture valid. Mic capture below needs no activation, so its order is free.
      if (options.captureSystemAudio && this.supportsSystemAudio()) {
        try {
          this.systemAudioStream = await navigator.mediaDevices.getDisplayMedia({
            video: true,   // Chrome requires video; we stop the track immediately
            audio: true,
            preferCurrentTab: false,
            selfBrowserSurface: 'exclude',
            systemAudio: 'include'
          });

          // Stop any video tracks (some browsers force a video track)
          this.systemAudioStream.getVideoTracks().forEach(track => track.stop());

          const audioTracks = this.systemAudioStream.getAudioTracks();
          if (audioTracks.length > 0) {
            this.hasSystemAudio = true;

            // Listen for user stopping the share mid-recording
            audioTracks[0].addEventListener('ended', () => {
              if (this.isRecording) {
                this.hasSystemAudio = false;
                this.systemAudioStream = null;
                if (this._systemSource) {
                  try { this._systemSource.disconnect(); } catch {}
                  this._systemSource = null;
                }
                if (this.onSystemAudioLost) this.onSystemAudioLost();
              }
            });
          } else {
            // No audio track obtained — continue with mic only
            this.systemAudioStream.getTracks().forEach(track => track.stop());
            this.systemAudioStream = null;
          }
        } catch (err) {
          // User cancelled the share dialog or browser doesn't support audio capture
          console.warn('System audio capture not available:', err.message);
          if (this.systemAudioStream) {
            this.systemAudioStream.getTracks().forEach(track => track.stop());
          }
          this.systemAudioStream = null;
        }
      }

      // 2. Get the microphone stream (no user activation required)
      this.audioStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: 44100
        }
      });

      // 3. Set up AudioContext
      this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
      this._micSource = this.audioContext.createMediaStreamSource(this.audioStream);

      // Analyser always watches the mic for waveform visualization
      this.analyserNode = this.audioContext.createAnalyser();
      this.analyserNode.fftSize = 256;
      this._micSource.connect(this.analyserNode);

      // 4. Determine the recording stream
      let recordingStream;
      if (this.hasSystemAudio && this.systemAudioStream) {
        // Mix mic + system audio into a single output stream
        this._mixDestination = this.audioContext.createMediaStreamDestination();
        this._micSource.connect(this._mixDestination);
        this._systemSource = this.audioContext.createMediaStreamSource(this.systemAudioStream);
        this._systemSource.connect(this._mixDestination);
        recordingStream = this._mixDestination.stream;
        this._mixedStream = recordingStream;
      } else {
        // Mic only — same as before
        recordingStream = this.audioStream;
        this._mixedStream = null;
      }

      // 5. Set up MediaRecorder on the recording stream
      const supportedMimeType = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4'
      ].find(type => MediaRecorder.isTypeSupported(type));

      this.mediaRecorder = supportedMimeType
        ? new MediaRecorder(recordingStream, { mimeType: supportedMimeType })
        : new MediaRecorder(recordingStream);

      // Stream the recording straight to disk instead of buffering every chunk
      // in memory for the whole session (that OOM-crashed long recordings).
      const recordingMimeType = this.mediaRecorder.mimeType || supportedMimeType || 'audio/webm';
      this._persistAudio = Boolean(options.meetingId);
      if (this._persistAudio) {
        AudioStorage.beginRecording(options.meetingId, recordingMimeType);
      }

      this._recordingStream = recordingStream;
      this._recordingMimeType = this.mediaRecorder.mimeType || supportedMimeType || '';
      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
          if (this._persistAudio) AudioStorage.appendChunk(e.data);
          // After a live reconnect a dedicated encoder feeds transcription.
          if (this.onChunk && !this._liveRecorder) this.onChunk(e.data);
        }
      };

      this.mediaRecorder.onstop = async () => {
        let result = null;
        if (this._persistAudio) {
          try {
            result = await AudioStorage.finishRecording();
          } catch (error) {
            console.error('Could not finalize recording audio:', error);
            result = { ok: false, size: 0, error };
          }
        }
        if (this.onStop) this.onStop(result);
        if (this._resolveStop) this._resolveStop(result);
        this._resolveStop = null;
      };

      this.mediaRecorder.start(500); // Small chunks keep live transcription responsive
      this.startTime = Date.now();
      this.isRecording = true;
      this.isPaused = false;

      this._startTimer();
      this._startWaveform();

      return true;
    } catch (err) {
      console.error('Failed to start recording:', err);
      if (this._persistAudio) {
        AudioStorage.abortRecording();
        this._persistAudio = false;
      }
      this._cleanupStreams();
      this.audioContext = null;
      this.mediaRecorder = null;
      this.isRecording = false;
      this.isPaused = false;
      this.hasSystemAudio = false;
      return false;
    } finally {
      this.isStarting = false;
    }
  },

  /**
   * Start a fresh encoder for live transcription only. A reconnected
   * transcription socket must receive a stream that begins with its own
   * container header; the main recorder's later chunks have none. The saved
   * recording keeps using the main recorder untouched.
   * @returns {number} Recording position in seconds where the new feed begins.
   */
  restartLiveFeed() {
    if (!this.isRecording || !this._recordingStream) return this.getElapsedMs() / 1000;
    this._stopLiveRecorder();
    const recorder = this._recordingMimeType
      ? new MediaRecorder(this._recordingStream, { mimeType: this._recordingMimeType })
      : new MediaRecorder(this._recordingStream);
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0 && this._liveRecorder === recorder && this.onChunk) this.onChunk(e.data);
    };
    this._liveRecorder = recorder;
    recorder.start(500);
    if (this.isPaused) recorder.pause();
    return this.getElapsedMs() / 1000;
  },

  _stopLiveRecorder() {
    const recorder = this._liveRecorder;
    this._liveRecorder = null;
    if (!recorder) return;
    // Detach first: the final chunk of the old feed must not reach the new socket.
    recorder.ondataavailable = null;
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* already stopped */ }
    }
  },

  pause() {
    if (!this.isRecording || this.isPaused) return;
    this.mediaRecorder.pause();
    if (this._liveRecorder?.state === 'recording') this._liveRecorder.pause();
    this.isPaused = true;
    this.pauseStart = Date.now();
    this._stopWaveform();
  },

  resume() {
    if (!this.isRecording || !this.isPaused) return;
    this.mediaRecorder.resume();
    if (this._liveRecorder?.state === 'paused') this._liveRecorder.resume();
    this.isPaused = false;
    if (this.pauseStart) {
      this.pausedDuration += Date.now() - this.pauseStart;
      this.pauseStart = null;
    }
    this._startWaveform();
  },

  stop() {
    if (this._stopPromise) return this._stopPromise;
    if (!this.isRecording) return Promise.resolve(null);

    this._stopPromise = new Promise(resolve => {
      this._resolveStop = resolve;
    });

    if (this.isPaused && this.pauseStart) {
      this.pausedDuration += Date.now() - this.pauseStart;
    }

    this.isRecording = false;
    this.isPaused = false;
    this.hasSystemAudio = false;

    this._stopTimer();
    this._stopWaveform();

    // Stop (not detach) the live feed so its last chunk still reaches the
    // transcriber. _liveRecorder stays set until the next start(), which keeps
    // the main recorder's header-less final chunk out of the live socket.
    if (this._liveRecorder && this._liveRecorder.state !== 'inactive') {
      try { this._liveRecorder.stop(); } catch { /* already stopped */ }
    }

    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    } else if (this._resolveStop) {
      // No active recorder means onstop will never fire, so drop any audio
      // session that was opened but never produced a finalizable part file.
      if (this._persistAudio) AudioStorage.abortRecording();
      this._resolveStop(null);
      this._resolveStop = null;
    }

    this._cleanupStreams();

    if (this.audioContext) {
      this.audioContext.close();
    }

    return this._stopPromise;
  },

  /** Stop all media tracks and clean up audio graph nodes. */
  _cleanupStreams() {
    if (this.audioStream) {
      this.audioStream.getTracks().forEach(track => track.stop());
      this.audioStream = null;
    }
    if (this.systemAudioStream) {
      this.systemAudioStream.getTracks().forEach(track => track.stop());
      this.systemAudioStream = null;
    }
    if (this._micSource) {
      try { this._micSource.disconnect(); } catch {}
      this._micSource = null;
    }
    if (this._systemSource) {
      try { this._systemSource.disconnect(); } catch {}
      this._systemSource = null;
    }
    this._mixDestination = null;
    this._mixedStream = null;
    this._recordingStream = null;
  },

  // The stream being recorded (mic, or mic + system audio mixed), for live
  // backends that read audio directly instead of MediaRecorder chunks.
  getRecordingStream() {
    return this.isRecording ? this._recordingStream : null;
  },

  getElapsedSeconds(at = Date.now()) {
    return Math.floor(this.getElapsedMs(at) / 1000);
  },

  /** Recorded (unpaused) time in milliseconds, measured up to `at`. */
  getElapsedMs(at = Date.now()) {
    if (!this.startTime) return 0;
    const now = this.isPaused && this.pauseStart ? this.pauseStart : at;
    return Math.max(0, now - this.startTime - this.pausedDuration);
  },

  getWaveformData() {
    if (!this.analyserNode) return new Uint8Array(0);
    const data = new Uint8Array(this.analyserNode.frequencyBinCount);
    this.analyserNode.getByteFrequencyData(data);
    return data;
  },

  _startTimer() {
    this._stopTimer();
    this.timerInterval = setInterval(() => {
      if (this.onTick) {
        this.onTick(this.getElapsedSeconds());
      }
    }, 200);
  },

  _stopTimer() {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  },

  _waveformRAF: null,

  _startWaveform() {
    const tick = () => {
      if (!this.isRecording || this.isPaused) return;
      if (this.onWaveform) {
        this.onWaveform(this.getWaveformData());
      }
      this._waveformRAF = requestAnimationFrame(tick);
    };
    tick();
  },

  _stopWaveform() {
    if (this._waveformRAF) {
      cancelAnimationFrame(this._waveformRAF);
      this._waveformRAF = null;
    }
  },

  /**
   * Convert a legacy browser-stored audio blob to base64
   */
  async blobToBase64(blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
  },

  /**
   * Convert base64 back to audio blob
   */
  base64ToBlob(base64) {
    const parts = base64.split(',');
    const mime = parts[0].match(/:(.*?);/)[1];
    const decoded = atob(parts[1]);
    const array = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
      array[i] = decoded.charCodeAt(i);
    }
    return new Blob([array], { type: mime });
  }
};
