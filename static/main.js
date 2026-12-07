// ==============================================================================
// GLOBAL SELECTORS & VARIABLES
// ==============================================================================
const canvas = document.getElementById("waveform-canvas");
const ctx = canvas.getContext("2d");
const watermark = document.getElementById("no-audio-watermark");

// Header badges
const simBadge = document.getElementById("sim-badge");
const connBadge = document.getElementById("connection-badge");
const connDot = document.getElementById("connection-dot");
const connText = document.getElementById("connection-text");
const hostIpText = document.getElementById("host-ip");

// Settings
const gainRange = document.getElementById("gain-range");
const gainValText = document.getElementById("gain-multiplier");

// Manual Override Buttons
const btnOverrideNone = document.getElementById("btn-override-none");
const btnOverrideHigh = document.getElementById("btn-override-high");
const btnOverrideLow = document.getElementById("btn-override-low");

// IR Status Elements
const irPulseContainer = document.getElementById("ir-pulse-container");
const irLabel = document.getElementById("ir-label");
const irBinary = document.getElementById("ir-binary");
const recStatusBadge = document.getElementById("rec-status-badge");

// Recordings
const recordingsContainer = document.getElementById("recordings-container");
const audioPlayer = document.getElementById("dashboard-audio-player");

// Live Stream Mute Selectors
const btnLiveMute = document.getElementById("btn-live-mute");
const liveMuteText = document.getElementById("live-mute-text");
const liveMuteIcon = document.getElementById("live-mute-icon");

// State cache
let lastReceivedWaveform = new Array(128).fill(0);
let currentDrawWaveform = new Array(128).fill(0);
let isEspConnected = false;
let activeRecordingFile = null; // Filename of recording playing in browser
let lastRecordingsJson = "";
let lastActiveRecordingFile = null;

// Initialize Host IP Display on Load
hostIpText.textContent = window.location.hostname + ":" + window.location.port;

// ==============================================================================
// HIGH-RESOLUTION CANVAS CONFIGURATION
// ==============================================================================
function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    
    // Scale drawing buffer to match high-resolution screens (Retina displays)
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
}

window.addEventListener("resize", resizeCanvas);
resizeCanvas();

// ==============================================================================
// CANVAS OSCILLOSCOPE DRAWER
// ==============================================================================
function drawOscilloscope() {
    requestAnimationFrame(drawOscilloscope);
    
    const w = canvas.width / (window.devicePixelRatio || 1);
    const h = canvas.height / (window.devicePixelRatio || 1);
    
    // 1. Semi-translucent sweep clear (creates the classic phosphor ghost trail!)
    ctx.fillStyle = "rgba(7, 9, 19, 0.15)";
    ctx.fillRect(0, 0, w, h);
    
    // 2. Draw Subtle Horizontal Grid
    ctx.strokeStyle = "rgba(255, 255, 255, 0.02)";
    ctx.lineWidth = 1;
    
    // Grid rows
    const rows = 6;
    for (let i = 1; i < rows; i++) {
        const y = (h / rows) * i;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
    }
    
    // Grid columns
    const cols = 10;
    for (let i = 1; i < cols; i++) {
        const x = (w / cols) * i;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
    }
    
    // Draw horizontal centerline
    ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    
    // 3. Render glowing audio wave
    if (!isEspConnected) {
        // If disconnected, let the waveform slowly flatten out
        for (let i = 0; i < currentDrawWaveform.length; i++) {
            currentDrawWaveform[i] *= 0.85; 
        }
    } else {
        // Interpolate current wave toward the latest data to smooth rendering jitter
        for (let i = 0; i < currentDrawWaveform.length; i++) {
            currentDrawWaveform[i] += (lastReceivedWaveform[i] - currentDrawWaveform[i]) * 0.45;
        }
    }
    
    // Draw the glow path
    ctx.beginPath();
    const len = currentDrawWaveform.length;
    const sliceWidth = w / (len - 1);
    
    for (let i = 0; i < len; i++) {
        const x = i * sliceWidth;
        
        // Scale factor: standard int16 is [-32768, 32767]. 
        // We'll normalize the amplitude visually. INMP441 normal range is typically +-3000.
        // Let's divide by 3000 to keep visual scaling highly responsive!
        const norm = currentDrawWaveform[i] / 3000.0;
        // Limit amplitude visually so it doesn't clip off the canvas borders
        const clampedNorm = Math.max(-0.95, Math.min(norm, 0.95));
        const y = (h / 2) - (clampedNorm * (h / 2));
        
        if (i === 0) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
    }
    
    // Create cyan-blue gradient stroke
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, "#00f2fe");
    grad.addColorStop(0.5, "#4facfe");
    grad.addColorStop(1, "#9b51e0");
    
    ctx.strokeStyle = grad;
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    
    // Visual glow shadow
    ctx.shadowBlur = 8;
    ctx.shadowColor = "rgba(0, 242, 254, 0.6)";
    
    ctx.stroke();
    
    // Reset shadow values for next draw pass
    ctx.shadowBlur = 0;
}

// Start visualizer loop
requestAnimationFrame(drawOscilloscope);

// ==============================================================================
// TELEMETRY AJAX POLLING
// ==============================================================================
function pollTelemetry() {
    fetch("/data")
        .then(res => res.json())
        .then(data => {
            // 1. ESP32 Connection and Simulation Badge Updates
            isEspConnected = data.esp_connected;
            
            if (isEspConnected) {
                connBadge.className = "badge badge-success";
                connDot.className = "badge-dot pulse-success";
                connText.textContent = "ESP32 ONLINE";
                watermark.classList.add("hide");
            } else {
                connBadge.className = "badge badge-error";
                connDot.className = "badge-dot pulse-error";
                connText.textContent = "ESP32 OFFLINE";
                watermark.classList.remove("hide");
            }
            
            if (data.simulate_mode) {
                simBadge.classList.remove("hide");
            } else {
                simBadge.classList.add("hide");
            }
            
            // 2. Waveform Buffer Update
            lastReceivedWaveform = data.waveform;
            
            // 3. Dynamic Gain Control State Sync (only set if not actively sliding)
            if (document.activeElement !== gainRange) {
                let sliderVal = 1;
                if (data.current_gain === 0.5) sliderVal = 0;
                else if (data.current_gain === 1.0) sliderVal = 1;
                else if (data.current_gain === 2.0) sliderVal = 2;
                else if (data.current_gain === 4.0) sliderVal = 3;
                
                gainRange.value = sliderVal;
                gainValText.textContent = data.current_gain.toFixed(1) + "x";
            }
            
            // 4. Update IR Sensor Core Status
            const ir = data.ir_status;
            irBinary.textContent = `STATE: ${ir}`;
            
            if (ir === 1) {
                irPulseContainer.className = "ir-indicator object-detected";
                irLabel.textContent = "OBJECT DETECTED";
            } else {
                irPulseContainer.className = "ir-indicator no-object";
                irLabel.textContent = "NO OBJECT";
            }
            
            // 5. Update WAV Recording State Indicator
            if (data.is_recording) {
                recStatusBadge.className = "rec-badge-active";
                recStatusBadge.textContent = "RECORDING...";
            } else {
                recStatusBadge.className = "rec-badge-inactive";
                recStatusBadge.textContent = "IDLE";
            }
            
            // 5.1 Update Live Audio Mute Button Appearance
            const isMuted = data.live_audio_muted;
            if (isMuted) {
                btnLiveMute.className = "btn-live-mute muted";
                liveMuteText.textContent = "Speaker: MUTED";
                liveMuteIcon.innerHTML = `
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                    <line x1="23" y1="9" x2="17" y2="15"/>
                    <line x1="17" y1="9" x2="23" y2="15"/>
                `;
            } else {
                btnLiveMute.className = "btn-live-mute";
                liveMuteText.textContent = "Speaker: ON";
                liveMuteIcon.innerHTML = `
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/>
                `;
            }
            
            // 6. Redraw Top Wave Recordings List only if there are actual updates
            const recsJson = JSON.stringify(data.recordings);
            if (recsJson !== lastRecordingsJson || activeRecordingFile !== lastActiveRecordingFile) {
                lastRecordingsJson = recsJson;
                lastActiveRecordingFile = activeRecordingFile;
                renderRecordingsList(data.recordings);
            }
        })
        .catch(err => {
            console.error("Dashboard polling telemetry failure:", err);
            // On hard network error, visual fallback
            isEspConnected = false;
            connBadge.className = "badge badge-error";
            connDot.className = "badge-dot pulse-error";
            connText.textContent = "SERVER UNREACHABLE";
            watermark.classList.remove("hide");
        });
}

// 60ms interval yields ~16Hz update frequency. Optimal for balancing browser resource consumption with latency
setInterval(pollTelemetry, 60);

// ==============================================================================
// WAV RECORDINGS GENERATOR
// ==============================================================================
function escapeHtmlAttribute(value) {
    return String(value).replace(/[&<>"']/g, function(character) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[character];
    });
}

function renderRecordingsList(recordings) {
    if (!recordings || recordings.length === 0) {
        recordingsContainer.innerHTML = `
            <div class="empty-recordings-state">
                <div class="loader-wave">
                    <span></span><span></span><span></span>
                </div>
                <p>Waiting for IR detections to start recordings...</p>
            </div>
        `;
        return;
    }
    
    let html = "";
    recordings.forEach(rec => {
        const isPlaying = (activeRecordingFile === rec.filename);
        const cardClass = isPlaying ? "recording-item playing" : "recording-item";
        
        // Custom Play/Pause icon based on state
        const buttonIcon = isPlaying 
            ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
            : `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
            
        html += `
            <div class="${cardClass}" id="card-${rec.filename}">
                <div class="rec-info-group">
                    <div class="rec-title-row">
                        <span class="rec-title">REC ${rec.id} (${rec.filename})</span>
                        ${isPlaying ? `
                            <div class="playing-equalizer">
                                <span></span><span></span><span></span>
                            </div>
                        ` : ''}
                    </div>
                    <span class="rec-date">${rec.timestamp}</span>
                    <div class="rec-specs">
                        <span>${rec.duration}s</span>
                        <span class="spec-divider">|</span>
                        <span>${rec.size_kb} KB</span>
                    </div>
                </div>
                <div class="rec-actions">
                    <button class="btn-play-toggle" onclick="togglePlayRecording('${rec.filename}')" title="${isPlaying ? 'Pause' : 'Play in Browser'}">
                        ${buttonIcon}
                    </button>
                    <button class="btn-transcribe-recording" type="button" data-transcribe-recording="${escapeHtmlAttribute(rec.filename)}" title="Transcribe this recording">Text</button>
                    <a class="btn-download-link" href="/recordings/${rec.filename}" download title="Download WAV">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                            <polyline points="7 10 12 15 17 10"/>
                            <line x1="12" y1="15" x2="12" y2="3"/>
                        </svg>
                    </a>
                </div>
            </div>
        `;
    });
    
    recordingsContainer.innerHTML = html;
}

// ==============================================================================
// NATIVE PLAYER MANAGER
// ==============================================================================
window.togglePlayRecording = function(filename) {
    if (activeRecordingFile === filename) {
        // Toggle: Pause
        audioPlayer.pause();
    } else {
        // Toggle: Play new file
        activeRecordingFile = filename;
        audioPlayer.src = `/recordings/${filename}`;
        audioPlayer.load(); // Forces the browser to load the new media resource!
        
        const playPromise = audioPlayer.play();
        if (playPromise !== undefined) {
            playPromise.then(() => {
                console.log(`Audio playback started: ${filename}`);
            }).catch(err => {
                console.error("Audio playback failed:", err);
                activeRecordingFile = null;
                pollTelemetry(); // Re-sync visual items
            });
        }
    }
    pollTelemetry(); // Rapid re-sync dashboard HTML updates
};

// Helper to notify Python backend of browser playback state
function syncPlaybackState(isActive) {
    fetch(`/set_playback_state?active=${isActive ? 1 : 0}`)
        .then(res => res.json())
        .then(data => {
            console.log("Playback sync active:", data.recording_playing);
        })
        .catch(err => console.error("Playback sync error:", err));
}

// Player events to handle visual states and auto-mute the PC speaker
audioPlayer.addEventListener("play", () => {
    syncPlaybackState(true);
});

audioPlayer.addEventListener("pause", () => {
    activeRecordingFile = null;
    syncPlaybackState(false);
    pollTelemetry();
});

audioPlayer.addEventListener("ended", () => {
    activeRecordingFile = null;
    syncPlaybackState(false);
    pollTelemetry();
});

// Live PC Speaker Mute Toggle Listener
btnLiveMute.addEventListener("click", () => {
    const isMuted = btnLiveMute.classList.contains("muted");
    const nextMute = isMuted ? 0 : 1;
    
    fetch(`/set_live_mute?muted=${nextMute}`)
        .then(res => res.json())
        .then(data => {
            console.log("Live stream speaker mute toggled:", data.live_audio_muted);
            pollTelemetry(); // Re-sync visual states instantly
        })
        .catch(err => console.error("Live stream mute toggle failure:", err));
});

// ==============================================================================
// INTERACTIVE DOM EVENT LISTENERS
// ==============================================================================

// Microphone Gain Dynamic Slider Trigger
gainRange.addEventListener("input", function() {
    const index = parseInt(this.value);
    const gainValues = [0.5, 1.0, 2.0, 4.0];
    const selectedGain = gainValues[index];
    
    gainValText.textContent = selectedGain.toFixed(1) + "x";
    
    fetch(`/set_gain?gain=${selectedGain}`)
        .then(res => res.json())
        .then(data => {
            if (data.status === "success") {
                console.log(`Gain boost updated: ${data.gain}x`);
            }
        })
        .catch(err => console.error("Gain boost update failure:", err));
});

// Simulate / Manual IR Overrides click actions
function setIROverride(status) {
    fetch(`/simulate_ir?status=${status}`)
        .then(res => res.json())
        .then(data => {
            console.log("IR simulation response:", data);
            
            // Highlight active button selection
            btnOverrideNone.classList.remove("active");
            btnOverrideHigh.classList.remove("active");
            btnOverrideLow.classList.remove("active");
            
            if (status === "none") btnOverrideNone.classList.add("active");
            else if (status === "1") btnOverrideHigh.classList.add("active");
            else if (status === "0") btnOverrideLow.classList.add("active");
            
            pollTelemetry(); // Prompt immediate dashboard update
        })
        .catch(err => console.error("IR override update failure:", err));
}

btnOverrideNone.addEventListener("click", () => setIROverride("none"));
btnOverrideHigh.addEventListener("click", () => setIROverride("1"));
btnOverrideLow.addEventListener("click", () => setIROverride("0"));