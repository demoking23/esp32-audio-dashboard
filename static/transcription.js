(() => {
    const engineStatus = document.getElementById("transcription-engine-status");
    const engineText = document.getElementById("transcription-engine-text");
    const languageSelect = document.getElementById("transcription-language");
    const fileInput = document.getElementById("audio-file-input");
    const dropzone = document.getElementById("audio-dropzone");
    const chooseAudioButton = document.getElementById("choose-audio-button");
    const sourceDetails = document.getElementById("audio-source-details");
    const selectedAudioName = document.getElementById("selected-audio-name");
    const selectedAudioMeta = document.getElementById("selected-audio-meta");
    const sourceAudioPlayer = document.getElementById("transcription-audio-player");
    const removeAudioButton = document.getElementById("remove-audio-button");
    const transcribeFileButton = document.getElementById("transcribe-file-button");
    const fileStatus = document.getElementById("file-transcription-status");
    const fileTranscriptOutput = document.getElementById("file-transcript-output");
    const fileTranscriptMeta = document.getElementById("file-transcript-meta");
    const copyFileButton = document.getElementById("copy-file-transcript");
    const downloadFileButton = document.getElementById("download-file-transcript");
    const tabButtons = Array.from(document.querySelectorAll("[data-transcription-mode]"));
    const fileMode = document.getElementById("file-mode");
    const liveMode = document.getElementById("live-mode");
    const startLiveButton = document.getElementById("start-live-button");
    const stopLiveButton = document.getElementById("stop-live-button");
    const liveMicOrb = document.getElementById("live-mic-orb");
    const liveCaptureTitle = document.getElementById("live-capture-title");
    const liveCaptureDescription = document.getElementById("live-capture-description");
    const liveSessionClock = document.getElementById("live-session-clock");
    const liveTranscriptOutput = document.getElementById("live-transcript-output");
    const liveTranscriptMeta = document.getElementById("live-transcript-meta");
    const copyLiveButton = document.getElementById("copy-live-transcript");
    const clearLiveButton = document.getElementById("clear-live-transcript");
    const liveSourceBrowserButton = document.getElementById("live-source-browser");
    const liveSourceEsp32Button = document.getElementById("live-source-esp32");

    const CHUNK_DURATION_MS = 6000;
    let engineAvailable = false;
    let selectedSource = null;
    let selectedObjectUrl = null;
    let fileTranscriptText = "";
    let liveTranscriptText = "";
    let liveStream = null;
    let liveRecorder = null;
    let liveActive = false;
    let liveChunkTimer = null;
    let liveClockTimer = null;
    let liveStartedAt = 0;
    let liveChunkIndex = 0;
    let livePendingChunks = 0;
    let liveChunks = [];
    let liveTranscriptEpoch = 0;
    let liveSourceMode = "browser";
    let livePollTimer = null;
    let liveAudioCursor = 0;
    let liveAudioDuration = 0;

    function setStatus(element, message, kind) {
        element.textContent = message;
        element.classList.remove("error", "success");
        if (kind) element.classList.add(kind);
    }

    function formatBytes(bytes) {
        if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
        return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    }

    function formatTime(seconds) {
        const value = Math.max(0, Math.floor(seconds || 0));
        const minutes = Math.floor(value / 60).toString().padStart(2, "0");
        const remainder = (value % 60).toString().padStart(2, "0");
        return minutes + ":" + remainder;
    }

    function showEmptyTranscript(container, title, detail) {
        container.innerHTML = "";
        const wrapper = document.createElement("div");
        wrapper.className = "transcript-empty-state";
        const mark = document.createElement("span");
        mark.className = "transcript-empty-mark";
        mark.textContent = "Aa";
        const message = document.createElement("p");
        message.textContent = title;
        const hint = document.createElement("small");
        hint.textContent = detail;
        wrapper.append(mark, message, hint);
        container.appendChild(wrapper);
    }

    function renderFileSegments(segments, fallbackText) {
        fileTranscriptOutput.innerHTML = "";
        const transcriptSegments = Array.isArray(segments) ? segments.filter(item => item.text) : [];
        if (!transcriptSegments.length && fallbackText) {
            transcriptSegments.push({ start: 0, text: fallbackText });
        }
        if (!transcriptSegments.length) {
            showEmptyTranscript(fileTranscriptOutput, "No speech detected in this audio.", "Try another clip or check the recording volume.");
            return;
        }
        transcriptSegments.forEach(segment => {
            const row = document.createElement("div");
            row.className = "transcript-segment";
            const time = document.createElement("span");
            time.className = "segment-time";
            time.textContent = formatTime(segment.start);
            const text = document.createElement("span");
            text.className = "segment-text";
            text.textContent = segment.text;
            row.append(time, text);
            fileTranscriptOutput.appendChild(row);
        });
    }

    async function checkEngineStatus() {
        try {
            const response = await fetch("/api/transcription/status");
            const status = await response.json();
            engineAvailable = Boolean(status.available);
            engineStatus.classList.toggle("ready", engineAvailable);
            engineStatus.classList.toggle("unavailable", !engineAvailable);
            engineText.textContent = status.message || (engineAvailable ? "Local transcription ready" : "Transcription unavailable");
            transcribeFileButton.disabled = !engineAvailable || !selectedSource;
            startLiveButton.disabled = !engineAvailable;
            if (!engineAvailable) {
                setStatus(fileStatus, status.message || "Local model unavailable", "error");
                liveCaptureDescription.textContent = status.message || "Install the local model to enable transcription.";
            }
        } catch (_error) {
            engineAvailable = false;
            engineStatus.classList.add("unavailable");
            engineText.textContent = "Transcription service unavailable";
            transcribeFileButton.disabled = true;
            startLiveButton.disabled = true;
            setStatus(fileStatus, "Could not reach the local transcription service", "error");
        }
    }

    function clearFileTranscript() {
        fileTranscriptText = "";
        copyFileButton.disabled = true;
        downloadFileButton.disabled = true;
        fileTranscriptMeta.textContent = "No transcript yet";
        showEmptyTranscript(fileTranscriptOutput, "Your transcript will appear here.", "Choose a file or transcribe a clip from the archive.");
    }

    function setSelectedFile(file) {
        if (!file) return;
        selectedSource = { kind: "upload", file: file };
        if (selectedObjectUrl) URL.revokeObjectURL(selectedObjectUrl);
        selectedObjectUrl = URL.createObjectURL(file);
        sourceAudioPlayer.src = selectedObjectUrl;
        selectedAudioName.textContent = file.name;
        selectedAudioMeta.textContent = formatBytes(file.size) + " · ready to transcribe";
        dropzone.classList.add("hide");
        sourceDetails.classList.remove("hide");
        transcribeFileButton.disabled = !engineAvailable;
        setStatus(fileStatus, "Audio ready", "success");
        clearFileTranscript();
    }

    function setSelectedArchive(filename) {
        selectedSource = { kind: "archive", filename: filename };
        if (selectedObjectUrl) {
            URL.revokeObjectURL(selectedObjectUrl);
            selectedObjectUrl = null;
        }
        sourceAudioPlayer.src = "/recordings/" + encodeURIComponent(filename);
        sourceAudioPlayer.load();
        selectedAudioName.textContent = filename;
        selectedAudioMeta.textContent = "Saved ESP32 recording · ready to transcribe";
        dropzone.classList.add("hide");
        sourceDetails.classList.remove("hide");
        transcribeFileButton.disabled = !engineAvailable;
        setStatus(fileStatus, "Archive clip ready", "success");
        clearFileTranscript();
    }

    function clearSelectedAudio() {
        selectedSource = null;
        fileInput.value = "";
        sourceAudioPlayer.pause();
        sourceAudioPlayer.removeAttribute("src");
        sourceAudioPlayer.load();
        if (selectedObjectUrl) URL.revokeObjectURL(selectedObjectUrl);
        selectedObjectUrl = null;
        sourceDetails.classList.add("hide");
        dropzone.classList.remove("hide");
        transcribeFileButton.disabled = true;
        setStatus(fileStatus, "Select a file or an archive clip");
        clearFileTranscript();
    }

    async function transcribeSelectedAudio() {
        if (!selectedSource || !engineAvailable || transcribeFileButton.disabled) return;
        transcribeFileButton.disabled = true;
        copyFileButton.disabled = true;
        downloadFileButton.disabled = true;
        setStatus(fileStatus, "Transcribing locally…");
        fileTranscriptMeta.textContent = "Processing on CPU";
        fileTranscriptOutput.innerHTML = "";
        const progress = document.createElement("div");
        progress.className = "transcript-empty-state";
        const message = document.createElement("p");
        message.textContent = "Listening to the audio…";
        const hint = document.createElement("small");
        hint.textContent = "The first run may take a few seconds while the model loads.";
        progress.append(message, hint);
        fileTranscriptOutput.appendChild(progress);

        const formData = new FormData();
        if (selectedSource.kind === "upload") {
            formData.append("audio", selectedSource.file, selectedSource.file.name);
        } else {
            formData.append("recording", selectedSource.filename);
        }
        formData.append("language", languageSelect.value);

        try {
            const response = await fetch("/api/transcribe", { method: "POST", body: formData });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "Transcription failed");
            fileTranscriptText = result.text || "";
            renderFileSegments(result.segments, result.text);
            const language = result.language ? result.language.toUpperCase() : "Unknown";
            fileTranscriptMeta.textContent = language + " · " + formatTime(result.duration) + " · " + (result.segments || []).length + " segments";
            setStatus(fileStatus, fileTranscriptText ? "Transcription complete" : "No speech detected", "success");
            copyFileButton.disabled = !fileTranscriptText;
            downloadFileButton.disabled = !fileTranscriptText;
        } catch (error) {
            showEmptyTranscript(fileTranscriptOutput, "Transcription did not finish.", error.message);
            setStatus(fileStatus, error.message, "error");
            fileTranscriptMeta.textContent = "Transcription failed";
        } finally {
            transcribeFileButton.disabled = !engineAvailable || !selectedSource;
        }
    }

    function renderLiveTranscript() {
        liveTranscriptOutput.innerHTML = "";
        const entries = liveChunks.filter(Boolean);
        if (!entries.length) {
            showEmptyTranscript(liveTranscriptOutput, "Live transcript is standing by.", "Start capture to see recognized speech here.");
            liveTranscriptText = "";
            copyLiveButton.disabled = true;
            liveTranscriptMeta.textContent = "0 chunks processed";
            return;
        }

        let transcriptParts = [];
        let completed = 0;
        entries.forEach(entry => {
            const row = document.createElement("div");
            row.className = "transcript-segment" + (entry.status === "processing" ? " pending" : "");
            const time = document.createElement("span");
            time.className = "segment-time";
            time.textContent = formatTime(entry.offset);
            const text = document.createElement("span");
            text.className = "segment-text";
            text.textContent = entry.text || (entry.status === "processing" ? "Transcribing this chunk…" : "No speech detected in this chunk.");
            row.append(time, text);
            liveTranscriptOutput.appendChild(row);
            if (entry.status === "complete") {
                completed += 1;
                if (entry.text) transcriptParts.push(entry.text);
            }
        });
        liveTranscriptText = transcriptParts.join(" ").trim();
        copyLiveButton.disabled = !liveTranscriptText;
        liveTranscriptMeta.textContent = completed + " / " + entries.length + " chunks processed";
        liveTranscriptOutput.scrollTop = liveTranscriptOutput.scrollHeight;
    }

    function setLiveClock() {
        if (!liveStartedAt) return;
        liveSessionClock.textContent = formatTime((Date.now() - liveStartedAt) / 1000);
    }

    function getRecorderOptions() {
        const options = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
        for (const mimeType of options) {
            if (window.MediaRecorder && MediaRecorder.isTypeSupported(mimeType)) return { mimeType: mimeType };
        }
        return undefined;
    }

    function getAudioExtension(mimeType) {
        const normalized = (mimeType || "").toLowerCase();
        if (normalized.includes("wav")) return ".wav";
        return normalized.includes("mp4") ? ".mp4" : ".webm";
    }

    function startNextLiveChunk() {
        if (!liveActive || !liveStream || !window.MediaRecorder) return;
        let recorder;
        try {
            recorder = new MediaRecorder(liveStream, getRecorderOptions());
        } catch (_error) {
            setLiveError("This browser cannot record audio in a supported format.");
            stopLiveCapture();
            return;
        }
        const chunks = [];
        recorder.ondataavailable = event => {
            if (event.data && event.data.size) chunks.push(event.data);
        };
        recorder.onerror = () => {
            setLiveError("Microphone capture interrupted.");
            if (liveActive) stopLiveCapture();
        };
        recorder.onstop = () => {
            if (liveChunkTimer) window.clearTimeout(liveChunkTimer);
            if (liveRecorder === recorder) liveRecorder = null;
            const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
            if (blob.size) sendLiveChunk(blob, ++liveChunkIndex, recorder.mimeType || blob.type, liveTranscriptEpoch);
            if (liveActive) {
                startNextLiveChunk();
            } else {
                finishLiveCaptureIfReady();
            }
        };
        liveRecorder = recorder;
        recorder.start();
        liveChunkTimer = window.setTimeout(() => {
            if (recorder.state === "recording") recorder.stop();
        }, CHUNK_DURATION_MS);
    }

    async function sendLiveChunk(blob, chunkNumber, mimeType, epoch, offsetSeconds) {
        const defaultOffset = (chunkNumber - 1) * (CHUNK_DURATION_MS / 1000);
        const entry = { index: chunkNumber, offset: offsetSeconds === undefined ? defaultOffset : offsetSeconds, status: "processing", text: "" };
        liveChunks.push(entry);
        livePendingChunks += 1;
        renderLiveTranscript();
        liveCaptureDescription.textContent = "Capturing in short chunks · " + livePendingChunks + " chunk" + (livePendingChunks === 1 ? "" : "s") + " processing";

        const formData = new FormData();
        const suffix = getAudioExtension(mimeType);
        formData.append("audio", blob, "live-chunk-" + chunkNumber + suffix);
        formData.append("language", languageSelect.value);
        try {
            const response = await fetch("/api/transcribe", { method: "POST", body: formData });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "Chunk transcription failed");
            if (epoch !== liveTranscriptEpoch) return;
            entry.status = "complete";
            entry.text = result.text || "";
        } catch (error) {
            if (epoch !== liveTranscriptEpoch) return;
            entry.status = "complete";
            entry.text = "Chunk " + chunkNumber + " error: " + error.message;
            entry.isError = true;
        } finally {
            if (epoch === liveTranscriptEpoch) {
                livePendingChunks = Math.max(0, livePendingChunks - 1);
                renderLiveTranscript();
                if (liveActive) {
                    liveCaptureDescription.textContent = "Capturing in 6-second chunks · each result appears here.";
                } else {
                    finishLiveCaptureIfReady();
                }
            }
        }
    }

    function setLiveError(message) {
        liveCaptureTitle.textContent = "Capture unavailable";
        liveCaptureDescription.textContent = message;
        liveCaptureDescription.classList.add("error");
        liveMicOrb.classList.remove("recording");
        startLiveButton.disabled = !engineAvailable;
        stopLiveButton.disabled = true;
        liveSourceBrowserButton.disabled = liveActive;
        liveSourceEsp32Button.disabled = liveActive;
    }

    function finishLiveCaptureIfReady() {
        if (liveActive || livePendingChunks > 0) return;
        if (liveStream) {
            liveStream.getTracks().forEach(track => track.stop());
            liveStream = null;
        }
        startLiveButton.disabled = !engineAvailable;
        stopLiveButton.disabled = true;
        liveSourceBrowserButton.disabled = false;
        liveSourceEsp32Button.disabled = false;
        liveMicOrb.classList.remove("recording");
        liveCaptureTitle.textContent = "Live session paused";
        liveCaptureDescription.textContent = "" + liveChunks.length + " audio chunk" + (liveChunks.length === 1 ? "" : "s") + " processed.";
    }

    async function startEsp32Capture() {
        startLiveButton.disabled = true;
        liveSourceBrowserButton.disabled = true;
        liveSourceEsp32Button.disabled = true;
        liveCaptureTitle.textContent = "Connecting to ESP32 audio…";
        liveCaptureDescription.textContent = "Checking the active dashboard stream.";
        liveCaptureDescription.classList.remove("error");
        try {
            const response = await fetch("/api/live-audio/status");
            const status = await response.json();
            if (!response.ok) throw new Error(status.error || "Could not read ESP32 stream status");
            if (!status.hardware_connected) {
                throw new Error(status.simulate_mode
                    ? "The dashboard is in simulation mode. Connect the ESP32 or switch to Browser microphone."
                    : "ESP32 audio is not connected yet. Wait for the device, or switch to Browser microphone.");
            }

            liveActive = true;
            liveStartedAt = Date.now();
            liveChunkIndex = 0;
            livePendingChunks = 0;
            liveChunks = [];
            liveAudioCursor = status.sequence || 0;
            liveAudioDuration = 0;
            liveTranscriptEpoch += 1;
            renderLiveTranscript();
            liveCaptureTitle.textContent = "Listening to ESP32";
            liveCaptureDescription.textContent = "Waiting for incoming hardware audio…";
            liveCaptureDescription.classList.remove("error");
            liveMicOrb.classList.add("recording");
            stopLiveButton.disabled = false;
            liveSourceBrowserButton.disabled = true;
            liveSourceEsp32Button.disabled = true;
            setLiveClock();
            liveClockTimer = window.setInterval(setLiveClock, 500);
            pollEsp32Audio();
        } catch (error) {
            setLiveError(error.message);
        }
    }

    async function pollEsp32Audio() {
        if (!liveActive || liveSourceMode !== "esp32") return;
        try {
            const response = await fetch("/api/live-audio/window?after=" + encodeURIComponent(liveAudioCursor));
            if (response.status === 204) {
                livePollTimer = window.setTimeout(pollEsp32Audio, 1200);
                return;
            }
            const result = response.ok ? null : await response.json();
            if (!response.ok) throw new Error((result && result.error) || "ESP32 live stream stopped");
            const blob = await response.blob();
            const sequence = Number(response.headers.get("X-Live-Audio-Sequence"));
            const duration = Number(response.headers.get("X-Live-Audio-Duration")) || 0;
            const gap = response.headers.get("X-Live-Audio-Gap") === "1";
            const epoch = liveTranscriptEpoch;
            const offset = liveAudioDuration;
            liveAudioCursor = Number.isFinite(sequence) ? sequence : liveAudioCursor;
            liveAudioDuration += duration;
            sendLiveChunk(blob, ++liveChunkIndex, "audio/wav", epoch, offset);
            if (gap) liveCaptureDescription.textContent = "Stream resumed after a short gap · transcribing incoming audio.";
            livePollTimer = window.setTimeout(pollEsp32Audio, 1200);
        } catch (error) {
            if (liveActive) {
                liveCaptureDescription.textContent = error.message;
                liveCaptureDescription.classList.add("error");
                stopLiveCapture();
            }
        }
    }

    async function startLiveCapture() {
        if (!engineAvailable || liveActive) return;
        if (liveSourceMode === "esp32") {
            await startEsp32Capture();
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setLiveError("Microphone capture needs a secure browser context. Open this dashboard on localhost or HTTPS.");
            return;
        }
        if (!window.MediaRecorder) {
            setLiveError("This browser does not support live audio recording.");
            return;
        }
        startLiveButton.disabled = true;
        liveSourceBrowserButton.disabled = true;
        liveSourceEsp32Button.disabled = true;
        liveCaptureTitle.textContent = "Requesting microphone…";
        liveCaptureDescription.textContent = "Choose Allow in your browser to begin.";
        liveCaptureDescription.classList.remove("error");
        try {
            liveStream = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            });
            liveActive = true;
            liveStartedAt = Date.now();
            liveChunkIndex = 0;
            livePendingChunks = 0;
            liveChunks = [];
            liveAudioDuration = 0;
            liveTranscriptEpoch += 1;
            renderLiveTranscript();
            liveCaptureTitle.textContent = "Listening now";
            liveCaptureDescription.textContent = "Capturing in 6-second chunks · each result appears here.";
            liveCaptureDescription.classList.remove("error");
            liveMicOrb.classList.add("recording");
            startLiveButton.disabled = true;
            stopLiveButton.disabled = false;
            liveSourceBrowserButton.disabled = true;
            liveSourceEsp32Button.disabled = true;
            setLiveClock();
            liveClockTimer = window.setInterval(setLiveClock, 500);
            startNextLiveChunk();
        } catch (error) {
            liveStream = null;
            startLiveButton.disabled = !engineAvailable;
            setLiveError(error.name === "NotAllowedError" ? "Microphone permission was denied. Allow access and try again." : "Could not open the microphone: " + error.message);
        }
    }

    function stopLiveCapture() {
        if (!liveActive) return;
        liveActive = false;
        if (liveClockTimer) window.clearInterval(liveClockTimer);
        liveClockTimer = null;
        if (livePollTimer) window.clearTimeout(livePollTimer);
        livePollTimer = null;
        if (liveChunkTimer) window.clearTimeout(liveChunkTimer);
        liveChunkTimer = null;
        if (liveRecorder && liveRecorder.state === "recording") {
            liveRecorder.stop();
        } else {
            finishLiveCaptureIfReady();
        }
        liveCaptureTitle.textContent = "Finishing last chunk…";
        liveCaptureDescription.textContent = "Waiting for the final speech segment to finish.";
        stopLiveButton.disabled = true;
    }

    function clearLiveTranscript() {
        liveTranscriptEpoch += 1;
        liveChunks = [];
        livePendingChunks = 0;
        liveTranscriptText = "";
        liveChunkIndex = 0;
        liveAudioDuration = 0;
        renderLiveTranscript();
    }

    function setLiveSource(source) {
        if (liveActive) return;
        liveSourceMode = source;
        liveSourceBrowserButton.classList.toggle("active", source === "browser");
        liveSourceEsp32Button.classList.toggle("active", source === "esp32");
        startLiveButton.innerHTML = source === "esp32"
            ? '<span class="record-dot"></span> Start ESP32 stream'
            : '<span class="record-dot"></span> Start live capture';
        liveCaptureTitle.textContent = source === "esp32" ? "Ready for ESP32 audio" : "Ready when you are";
        liveCaptureDescription.textContent = source === "esp32"
            ? "Transcribe the incoming dashboard stream without browser microphone access."
            : "Allow microphone access to start a live session.";
        liveCaptureDescription.classList.remove("error");
    }

    async function copyText(text, button, label) {
        if (!text) return;
        try {
            await navigator.clipboard.writeText(text);
            const previous = button.textContent;
            button.textContent = "Copied";
            window.setTimeout(() => { button.textContent = previous || label; }, 1100);
        } catch (_error) {
            button.textContent = "Copy blocked";
            window.setTimeout(() => { button.textContent = label; }, 1200);
        }
    }

    function downloadText(text, filename) {
        if (!text) return;
        const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename.replace(/\.[^.]+$/, "") + ".txt";
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function setMode(mode) {
        const showFile = mode === "file";
        fileMode.classList.toggle("hide", !showFile);
        liveMode.classList.toggle("hide", showFile);
        tabButtons.forEach(button => {
            const active = button.dataset.transcriptionMode === mode;
            button.classList.toggle("active", active);
            button.setAttribute("aria-selected", active ? "true" : "false");
        });
    }

    window.transcribeArchivedRecording = async function(filename) {
        setMode("file");
        const hiddenPlayer = document.getElementById("dashboard-audio-player");
        if (hiddenPlayer) hiddenPlayer.pause();
        setSelectedArchive(filename);
        document.querySelector(".transcription-workspace").scrollIntoView({ behavior: "smooth", block: "center" });
        await transcribeSelectedAudio();
    };

    chooseAudioButton.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("click", event => {
        if (!event.target.closest("button")) fileInput.click();
    });
    dropzone.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            fileInput.click();
        }
    });
    fileInput.addEventListener("change", () => setSelectedFile(fileInput.files && fileInput.files[0]));
    ["dragenter", "dragover"].forEach(type => dropzone.addEventListener(type, event => {
        event.preventDefault();
        dropzone.classList.add("dragging");
    }));
    ["dragleave", "drop"].forEach(type => dropzone.addEventListener(type, event => {
        event.preventDefault();
        dropzone.classList.remove("dragging");
    }));
    dropzone.addEventListener("drop", event => setSelectedFile(event.dataTransfer.files && event.dataTransfer.files[0]));
    removeAudioButton.addEventListener("click", clearSelectedAudio);
    transcribeFileButton.addEventListener("click", transcribeSelectedAudio);
    copyFileButton.addEventListener("click", () => copyText(fileTranscriptText, copyFileButton, "Copy"));
    downloadFileButton.addEventListener("click", () => {
        const filename = selectedSource && (selectedSource.kind === "archive" ? selectedSource.filename : selectedSource.file.name);
        downloadText(fileTranscriptText, filename || "transcript");
    });
    document.addEventListener("click", event => {
        const button = event.target.closest("[data-transcribe-recording]");
        if (button) window.transcribeArchivedRecording(button.dataset.transcribeRecording);
    });
    tabButtons.forEach(button => button.addEventListener("click", () => setMode(button.dataset.transcriptionMode)));
    startLiveButton.addEventListener("click", startLiveCapture);
    stopLiveButton.addEventListener("click", stopLiveCapture);
    liveSourceBrowserButton.addEventListener("click", () => setLiveSource("browser"));
    liveSourceEsp32Button.addEventListener("click", () => setLiveSource("esp32"));
    copyLiveButton.addEventListener("click", () => copyText(liveTranscriptText, copyLiveButton, "Copy"));
    clearLiveButton.addEventListener("click", clearLiveTranscript);

    checkEngineStatus();
})();