import os
import sys
import time
import socket
import threading
import queue
import wave
import argparse
import datetime
import tempfile
import importlib.util
import io
from collections import deque
from flask import Flask, Response, jsonify, render_template, request, send_from_directory
from werkzeug.utils import secure_filename
import numpy as np

# ==============================================================================
# CONFIGURATION & CONSTANTS
# ==============================================================================
SAMPLE_RATE = 16000
BLOCK_SIZE = 128  # Number of samples per packet (128 samples * 2 bytes = 256 bytes)
PACKET_SIZE = 257  # 1 byte IR + 256 bytes Audio

# Import sounddevice gracefully
try:
    import sounddevice as sd
    HAS_SOUNDDEVICE = True
except Exception as e:
    print(f"[*] Warning: sounddevice could not be initialized ({e}). Speaker playback disabled.")
    HAS_SOUNDDEVICE = False

# Setup directories
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
RECORDINGS_DIR = os.path.join(BASE_DIR, "recordings")
os.makedirs(RECORDINGS_DIR, exist_ok=True)

# Transcription stays local. Set FASTER_WHISPER_MODEL_PATH to override discovery.
def find_local_whisper_model():
    configured_path = os.environ.get("FASTER_WHISPER_MODEL_PATH")
    candidates = []
    if configured_path:
        candidates.append(configured_path)

    candidates.append(r"D:\voicebox\model\models--Systran--faster-whisper-base")
    hf_home = os.environ.get("HF_HOME", os.path.join(os.path.expanduser("~"), ".cache", "huggingface"))
    candidates.append(os.path.join(hf_home, "hub", "models--Systran--faster-whisper-base"))

    for candidate in candidates:
        if not candidate or not os.path.isdir(candidate):
            continue
        if os.path.isfile(os.path.join(candidate, "model.bin")):
            return candidate
        snapshots = os.path.join(candidate, "snapshots")
        if os.path.isdir(snapshots):
            valid_snapshots = [
                os.path.join(snapshots, name)
                for name in os.listdir(snapshots)
                if os.path.isfile(os.path.join(snapshots, name, "model.bin"))
            ]
            if valid_snapshots:
                return max(valid_snapshots, key=os.path.getmtime)
    return None


WHISPER_MODEL_PATH = find_local_whisper_model()
whisper_model = None
whisper_model_lock = threading.Lock()
transcription_lock = threading.Lock()
MAX_AUDIO_UPLOAD_BYTES = 80 * 1024 * 1024
ALLOWED_AUDIO_EXTENSIONS = {".wav", ".mp3", ".m4a", ".mp4", ".ogg", ".webm", ".flac", ".aac"}
live_audio_lock = threading.Lock()
live_audio_blocks = deque(maxlen=1200)  # About 9.6 seconds at 128 samples per block.
live_audio_sequence = 0


def get_whisper_model():
    """Load the already-downloaded model once, without a network fallback."""
    global whisper_model
    if whisper_model is not None:
        return whisper_model
    with whisper_model_lock:
        if whisper_model is not None:
            return whisper_model
        if importlib.util.find_spec("faster_whisper") is None:
            raise RuntimeError("faster-whisper is not installed. Install it with: pip install faster-whisper")
        if not WHISPER_MODEL_PATH:
            raise RuntimeError(
                "The local faster-whisper-base model was not found. Set FASTER_WHISPER_MODEL_PATH to its folder."
            )
        from faster_whisper import WhisperModel
        whisper_model = WhisperModel(WHISPER_MODEL_PATH, device="cpu", compute_type="int8")
        return whisper_model


def transcribe_audio_file(file_path, language=None):
    """Run one transcription on CPU and return JSON-friendly segment data."""
    model = get_whisper_model()
    with transcription_lock:
        segments, info = model.transcribe(
            file_path,
            language=language or None,
            beam_size=3,
            vad_filter=True,
            condition_on_previous_text=False,
        )
        rows = [
            {"start": round(segment.start, 2), "end": round(segment.end, 2), "text": segment.text.strip()}
            for segment in segments
            if segment.text.strip()
        ]
    return {
        "text": " ".join(row["text"] for row in rows).strip(),
        "language": info.language,
        "duration": round(info.duration, 2) if info.duration else 0,
        "segments": rows,
    }

# ==============================================================================
# APPLICATION STATE
# ==============================================================================
state = {
    "esp_connected": False,
    "ir_status": 0,          # 0 = No Object, 1 = Object Detected
    "current_gain": 1.0,     # Slider multiplier (0.5x, 1x, 2x, 4x)
    "waveform_buffer": np.zeros(1024, dtype=np.int16), # Sliding window
    "recordings": [],        # List of metadata dicts for top 6 recordings
    "is_recording": False,   # Active WAV recording state
    "simulate_mode": True,   # Run in offline simulation mode (default to true on start)
    "manual_ir_override": None, # Web override for testing
    "live_audio_muted": True,  # Live audio PC speaker mute toggle (default muted on startup)
    "recording_playing": False, # Active browser playback mute sync
    "forced_simulation": False # Disable hardware connection thread if True
}
state_lock = threading.Lock()

# Audio playback queue
audio_queue = queue.Queue(maxsize=200)

# WAV writing variables
active_wav_file = None
active_wav_path = None
active_wav_samples_written = 0

# ==============================================================================
# LOGGING & HELPERS
# ==============================================================================
def log(msg):
    timestamp = datetime.datetime.now().strftime("%H:%M:%S.%f")[:-3]
    print(f"[{timestamp}] {msg}")

def get_local_ip():
    """Dynamically fetch the local network IP of this PC."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        # Doesn't need to connect, just gets local interface IP
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"

# ==============================================================================
# AUDIO PROCESSING & RECORDING MANAGER
# ==============================================================================
def process_audio_block(raw_samples):
    """
    Applies signal processing to a single 128-sample block:
    1. DC Offset Removal
    2. Volume scaling by current gain
    3. Output clipping to prevent overflow
    """
    with state_lock:
        gain = state["current_gain"]
    
    # 1. DC Offset Removal
    # Subtracting the mean center aligns the audio wave around zero
    samples_float = raw_samples.astype(np.float32)
    mean_val = np.mean(samples_float)
    samples_float -= mean_val
    
    # 2. Dynamic Gain Control
    samples_float *= gain
    
    # 3. Dynamic Range Clipping
    samples_float = np.clip(samples_float, -32768.0, 32767.0)
    
    return samples_float.astype(np.int16)

def update_waveform_buffer(processed_samples):
    """Updates the sliding circular display buffer with new samples."""
    global live_audio_sequence
    with state_lock:
        # Shift old samples left, append new ones to the end
        state["waveform_buffer"] = np.roll(state["waveform_buffer"], -len(processed_samples))
        state["waveform_buffer"][-len(processed_samples):] = processed_samples
    with live_audio_lock:
        live_audio_sequence += 1
        live_audio_blocks.append((live_audio_sequence, np.asarray(processed_samples, dtype=np.int16).copy()))

def update_recordings_list():
    """Scans the recordings folder and compiles the 6 most recent files."""
    if not os.path.exists(RECORDINGS_DIR):
        return
    
    files = [f for f in os.listdir(RECORDINGS_DIR) if f.endswith(".wav")]
    files_with_mtime = []
    
    for f in files:
        path = os.path.join(RECORDINGS_DIR, f)
        mtime = os.path.getmtime(path)
        size_bytes = os.path.getsize(path)
        files_with_mtime.append((f, path, mtime, size_bytes))
    
    # Sort by modification time descending (newest first)
    files_with_mtime.sort(key=lambda x: x[2], reverse=True)
    
    top_recordings = []
    # Keep only the top 6 recordings
    for idx, (filename, path, mtime, size_bytes) in enumerate(files_with_mtime[:6]):
        # Calculate duration
        # Mono, 16000Hz, 16-bit PCM = 32000 bytes per second
        duration_sec = size_bytes / 32000.0 if size_bytes > 44 else 0.0
        timestamp_str = datetime.datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M:%S")
        
        top_recordings.append({
            "id": idx + 1,
            "filename": filename,
            "timestamp": timestamp_str,
            "duration": round(duration_sec, 1),
            "size_kb": round(size_bytes / 1024.0, 1)
        })
        
    with state_lock:
        state["recordings"] = top_recordings

def manage_wav_recording(ir_val, processed_samples):
    """
    Automatically manages WAV file writing based on the IR sensor state.
    IR = 1: Record
    IR = 0: Idle
    """
    global active_wav_file, active_wav_path, active_wav_samples_written
    
    with state_lock:
        recording_active = state["is_recording"]
    
    # Transition: Start Recording
    if ir_val == 1 and not recording_active:
        # Find next available recording number (recording_001.wav, etc.)
        existing_numbers = []
        for f in os.listdir(RECORDINGS_DIR):
            if f.startswith("recording_") and f.endswith(".wav"):
                try:
                    num = int(f.split("_")[1].split(".")[0])
                    existing_numbers.append(num)
                except ValueError:
                    pass
        next_num = max(existing_numbers) + 1 if existing_numbers else 1
        filename = f"recording_{next_num:03d}.wav"
        
        active_wav_path = os.path.join(RECORDINGS_DIR, filename)
        log(f"IR Trigger High! Starting recording: {filename}")
        
        try:
            active_wav_file = wave.open(active_wav_path, 'wb')
            active_wav_file.setnchannels(1)
            active_wav_file.setsampwidth(2) # 16-bit PCM = 2 bytes
            active_wav_file.setframerate(SAMPLE_RATE)
            active_wav_samples_written = 0
            
            with state_lock:
                state["is_recording"] = True
        except Exception as e:
            log(f"Error creating WAV file: {e}")
            active_wav_file = None
            
    # During Recording: Write samples
    if active_wav_file is not None and ir_val == 1:
        try:
            active_wav_file.writeframes(processed_samples.tobytes())
            active_wav_samples_written += len(processed_samples)
        except Exception as e:
            log(f"Error writing to WAV file: {e}")
            
    # Transition: Stop Recording
    if ir_val == 0 and recording_active:
        log("IR Trigger Low. Stopping recording.")
        if active_wav_file is not None:
            try:
                active_wav_file.close()
                log(f"Saved recording ({round(active_wav_samples_written / SAMPLE_RATE, 1)}s): {os.path.basename(active_wav_path)}")
            except Exception as e:
                log(f"Error closing WAV file: {e}")
            active_wav_file = None
            active_wav_path = None
        
        with state_lock:
            state["is_recording"] = False
        
        # Scan folder to refresh recording list
        update_recordings_list()

# ==============================================================================
# CONCURRENT THREADS
# ==============================================================================
def audio_playback_worker():
    """Feeds processed audio blocks from the queue to the host speaker."""
    if not HAS_SOUNDDEVICE:
        log("Playback thread terminated: sounddevice library missing.")
        return
        
    log("Initializing local audio playback stream...")
    try:
        # Open audio output stream
        stream = sd.OutputStream(
            samplerate=SAMPLE_RATE,
            channels=1,
            dtype='int16',
            blocksize=BLOCK_SIZE
        )
        stream.start()
        
        while True:
            try:
                # Retrieve audio block (blocking wait up to 1 second)
                block = audio_queue.get(timeout=1.0)
                
                # Check if live audio should be muted
                with state_lock:
                    should_mute = state["live_audio_muted"] or state["recording_playing"]
                
                if should_mute:
                    # Write silent block (zeros) to keep stream alive and prevent delay/distortion when unmuting
                    stream.write(np.zeros_like(block))
                else:
                    stream.write(block)
                    
                audio_queue.task_done()
            except queue.Empty:
                continue
            except Exception as e:
                log(f"Playback output exception: {e}")
                
    except Exception as e:
        log(f"Could not open audio device for playback: {e}")

def tcp_receiver_worker(esp_ip, port):
    """Main TCP Client thread connecting to the ESP32 server."""
    log(f"TCP client thread started. Target ESP32: {esp_ip}:{port}")
    
    reconnect_interval = 2.0
    buffer = bytearray()
    
    while True:
        with state_lock:
            forced_sim = state["forced_simulation"]
            
        if forced_sim:
            # Sleep if forced simulation is active
            time.sleep(1.0)
            continue
            
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(4.0)
        
        try:
            log(f"Attempting connection to ESP32 at {esp_ip}:{port}...")
            sock.connect((esp_ip, port))
            log("Connected to ESP32 TCP server!")
            
            with state_lock:
                state["esp_connected"] = True
                state["simulate_mode"] = False  # Deactivate simulation, use real hardware
                
            buffer.clear()
            
            while True:
                # Read socket data
                # Packet format is exactly 257 bytes
                needed = PACKET_SIZE - len(buffer)
                data = sock.recv(needed)
                
                if not data:
                    log("ESP32 closed TCP connection.")
                    break
                    
                buffer.extend(data)
                
                # Check if we have complete packet
                while len(buffer) >= PACKET_SIZE:
                    packet = buffer[:PACKET_SIZE]
                    del buffer[:PACKET_SIZE]
                    
                    # 1. Extract IR status
                    raw_ir = int(packet[0])
                    
                    # Apply Web Dashboard manual override if enabled
                    with state_lock:
                        override_ir = state["manual_ir_override"]
                    
                    ir_val = override_ir if override_ir is not None else raw_ir
                    
                    with state_lock:
                        state["ir_status"] = ir_val
                    
                    # 2. Extract PCM samples (128 samples * 2 bytes = 256 bytes)
                    audio_bytes = packet[1:257]
                    raw_samples = np.frombuffer(audio_bytes, dtype=np.int16)
                    
                    # 3. Process signal (DC filter, Gain multiplier, clip)
                    processed = process_audio_block(raw_samples)
                    
                    # 4. Update live circular buffer
                    update_waveform_buffer(processed)
                    
                    # 5. Push to playback queue (skip if full to avoid lag/memory buildup)
                    if HAS_SOUNDDEVICE:
                        try:
                            audio_queue.put_nowait(processed)
                        except queue.Full:
                            # Drop oldest chunk if queue overflows
                            try:
                                audio_queue.get_nowait()
                                audio_queue.put_nowait(processed)
                            except Exception:
                                pass
                                
                    # 6. Feed to recording manager
                    manage_wav_recording(ir_val, processed)
                    
        except socket.timeout:
            log("TCP socket connection timeout.")
        except Exception as e:
            log(f"TCP connection error: {e}")
        finally:
            sock.close()
            with state_lock:
                state["esp_connected"] = False
                if not state["forced_simulation"]:
                    state["simulate_mode"] = True  # Fallback to simulation
            log(f"Disconnected. Reconnecting in {reconnect_interval}s...")
            time.sleep(reconnect_interval)

def simulation_worker():
    """Generates synthetic audio stream and periodic IR pulses for offline testing."""
    log("Simulation worker thread active.")
    
    t_step = 0
    ir_toggle_timer = time.time()
    current_sim_ir = 0
    
    while True:
        with state_lock:
            sim_active = state["simulate_mode"]
            
        if not sim_active:
            time.sleep(0.5)
            continue
            
        # 128 samples at 16000Hz represents 8 milliseconds of audio
        time.sleep(0.008)
        
        # 1. Synthesize Audio Waveform
        # Mix in a 440Hz sine wave, a 220Hz square wave, and Gaussian white noise
        # To simulate a DC offset, we inject an initial mean offset (+500)
        t_array = np.arange(t_step, t_step + BLOCK_SIZE) / SAMPLE_RATE
        sine_440 = np.sin(2 * np.pi * 440.0 * t_array) * 1200
        harmonics = np.sin(2 * np.pi * 880.0 * t_array) * 300
        noise = np.random.normal(0, 80, BLOCK_SIZE)
        dc_offset = 600.0  # Ambient mic DC offset
        
        synthetic_raw = (sine_440 + harmonics + noise + dc_offset).astype(np.int16)
        t_step += BLOCK_SIZE
        
        # 2. Simulate IR obstacle sensor
        # Autotoggle IR status every 12 seconds for testing (stay high for 4 seconds)
        now = time.time()
        with state_lock:
            override_ir = state["manual_ir_override"]
            
        if override_ir is not None:
            current_sim_ir = override_ir
        else:
            elapsed = now - ir_toggle_timer
            if current_sim_ir == 0 and elapsed > 10.0:
                current_sim_ir = 1
                ir_toggle_timer = now
                log("[SIM] Obstacle DETECTED!")
            elif current_sim_ir == 1 and elapsed > 4.0:
                current_sim_ir = 0
                ir_toggle_timer = now
                log("[SIM] Obstacle CLEARED!")
                
        with state_lock:
            state["ir_status"] = current_sim_ir
            state["esp_connected"] = True  # Always "connected" in simulation
            
        # 3. Process synthetic audio
        processed = process_audio_block(synthetic_raw)
        
        # 4. Update dashboard waveform circular buffer
        update_waveform_buffer(processed)
        
        # 5. Playback audio locally
        if HAS_SOUNDDEVICE:
            try:
                audio_queue.put_nowait(processed)
            except queue.Full:
                try:
                    audio_queue.get_nowait()
                    audio_queue.put_nowait(processed)
                except Exception:
                    pass
                    
        # 6. WAV recording writing
        manage_wav_recording(current_sim_ir, processed)

# ==============================================================================
# FLASK WEB SERVER CONFIGURATION
# ==============================================================================
app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_AUDIO_UPLOAD_BYTES


@app.errorhandler(413)
def audio_upload_too_large(_error):
    return jsonify({"error": "Audio file is too large. The upload limit is 80 MB."}), 413

# Prevent Flask caching for AJAX responsiveness
@app.after_request
def add_header(response):
    response.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, post-check=0, pre-check=0, max-age=0'
    response.headers['Pragma'] = 'no-cache'
    response.headers['Expires'] = '-1'
    return response

@app.route("/")
def index():
    return render_template("index.html")

@app.route("/data")
def get_data():
    """Polled by AJAX to get status, audio waveform, and recordings list."""
    with state_lock:
        ir_val = state["ir_status"]
        esp_conn = state["esp_connected"]
        gain = state["current_gain"]
        is_rec = state["is_recording"]
        sim_mode = state["simulate_mode"]
        recs = list(state["recordings"])
        live_mute = state["live_audio_muted"]
        rec_play = state["recording_playing"]
        
        # Downsample the 1024 waveform buffer to 128 points for visual transmission
        wave_arr = state["waveform_buffer"]
        downsampled_wave = wave_arr[::8].tolist()  # 1024 / 8 = 128 points
        
    return jsonify({
        "esp_connected": esp_conn,
        "ir_status": ir_val,
        "current_gain": gain,
        "is_recording": is_rec,
        "simulate_mode": sim_mode,
        "waveform": downsampled_wave,
        "recordings": recs,
        "live_audio_muted": live_mute,
        "recording_playing": rec_play
    })

@app.route("/set_gain")
def set_gain():
    """Saves new volume gain coefficient adjusted by the dashboard slider."""
    try:
        gain_val = float(request.args.get("gain", 1.0))
        if gain_val in [0.5, 1.0, 2.0, 4.0]:
            with state_lock:
                state["current_gain"] = gain_val
            log(f"Volume gain multiplier changed to: {gain_val}x")
            return jsonify({"status": "success", "gain": gain_val})
        return jsonify({"status": "error", "message": "Invalid gain value"}), 400
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 400

@app.route("/simulate_ir")
def simulate_ir():
    """Allows manual override of the IR obstacle state via dashboard button."""
    try:
        val = request.args.get("status")
        with state_lock:
            if val == "1":
                state["manual_ir_override"] = 1
                log("[WEB] Manual IR Override: OBJECT DETECTED")
            elif val == "0":
                state["manual_ir_override"] = 0
                log("[WEB] Manual IR Override: NO OBJECT")
            else:
                state["manual_ir_override"] = None
                log("[WEB] Manual IR Override released (resuming ESP32/sensor tracking)")
        return jsonify({"status": "success", "override": state["manual_ir_override"]})
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 400

@app.route("/set_live_mute")
def set_live_mute():
    """Toggles live PC speaker playback muting state."""
    try:
        val = request.args.get("muted", "0")
        with state_lock:
            state["live_audio_muted"] = (val == "1")
        log(f"Live PC speaker mute changed to: {state['live_audio_muted']}")
        return jsonify({"status": "success", "live_audio_muted": state["live_audio_muted"]})
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 400

@app.route("/set_playback_state")
def set_playback_state():
    """Syncs the browser playback state so Python can auto-mute the speakers."""
    try:
        val = request.args.get("active", "0")
        with state_lock:
            state["recording_playing"] = (val == "1")
        log(f"Browser playback active sync set to: {state['recording_playing']}")
        return jsonify({"status": "success", "recording_playing": state["recording_playing"]})
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 400

@app.route("/recordings/<path:filename>")
def serve_recording(filename):
    """Serves recorded WAV files directly to the browser native playbacks."""
    return send_from_directory(RECORDINGS_DIR, filename, as_attachment=False)


@app.route("/api/transcription/status")
def transcription_status():
    """Reports whether the local transcription package and model are available."""
    package_available = importlib.util.find_spec("faster_whisper") is not None
    model_available = bool(WHISPER_MODEL_PATH)
    return jsonify({
        "available": package_available and model_available,
        "package_available": package_available,
        "model_available": model_available,
        "message": "Local CPU transcription ready" if package_available and model_available else (
            "Install faster-whisper" if not package_available else "Local faster-whisper-base model not found"
        ),
    })


@app.route("/api/live-audio/status")
def live_audio_status():
    """Returns the current ESP32 stream cursor for incremental transcription."""
    with state_lock:
        hardware_connected = state["esp_connected"] and not state["simulate_mode"]
        simulate_mode = state["simulate_mode"]
    with live_audio_lock:
        sequence = live_audio_sequence
    return jsonify({
        "hardware_connected": hardware_connected,
        "simulate_mode": simulate_mode,
        "sequence": sequence,
        "sample_rate": SAMPLE_RATE,
    })


@app.route("/api/live-audio/window")
def live_audio_window():
    """Returns new ESP32 PCM samples as a WAV chunk for live transcription."""
    with state_lock:
        hardware_connected = state["esp_connected"] and not state["simulate_mode"]
    if not hardware_connected:
        return jsonify({"error": "ESP32 live audio is not connected. Connect the device or use browser microphone capture."}), 409

    try:
        after_sequence = max(0, int(request.args.get("after", "0")))
    except ValueError:
        return jsonify({"error": "Invalid live audio cursor."}), 400

    with live_audio_lock:
        blocks = list(live_audio_blocks)
    new_blocks = [item for item in blocks if item[0] > after_sequence]
    if len(new_blocks) < 300:
        return Response(status=204)

    gap_detected = bool(blocks and after_sequence < blocks[0][0] - 1)
    if len(new_blocks) > 900:
        new_blocks = new_blocks[-900:]
        gap_detected = True

    pcm_data = np.concatenate([item[1] for item in new_blocks]).astype(np.int16, copy=False).tobytes()
    wav_buffer = io.BytesIO()
    with wave.open(wav_buffer, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(SAMPLE_RATE)
        wav_file.writeframes(pcm_data)

    duration = len(pcm_data) / (SAMPLE_RATE * 2)
    response = Response(wav_buffer.getvalue(), mimetype="audio/wav")
    response.headers["X-Live-Audio-Sequence"] = str(new_blocks[-1][0])
    response.headers["X-Live-Audio-Duration"] = f"{duration:.2f}"
    response.headers["X-Live-Audio-Gap"] = "1" if gap_detected else "0"
    return response


@app.route("/api/transcribe", methods=["POST"])
def transcribe_audio():
    """Transcribes an uploaded clip or a WAV already in the recordings archive."""
    upload = request.files.get("audio")
    temp_path = None
    source_name = "Audio"

    try:
        if upload and upload.filename:
            source_name = secure_filename(upload.filename) or "audio-upload"
            suffix = os.path.splitext(source_name)[1].lower()
            if suffix not in ALLOWED_AUDIO_EXTENSIONS:
                return jsonify({"error": "Use a WAV, MP3, M4A, OGG, FLAC, AAC, or WebM audio file."}), 400
            with tempfile.NamedTemporaryFile(prefix="aether_transcribe_", suffix=suffix, delete=False) as temp_file:
                temp_path = temp_file.name
            upload.save(temp_path)
            audio_path = temp_path
        else:
            requested_name = request.form.get("recording", "")
            source_name = secure_filename(requested_name)
            if not source_name or source_name != requested_name:
                return jsonify({"error": "Choose a valid archived recording."}), 400
            suffix = os.path.splitext(source_name)[1].lower()
            if suffix not in ALLOWED_AUDIO_EXTENSIONS:
                return jsonify({"error": "Only supported audio recordings can be transcribed."}), 400
            audio_path = os.path.realpath(os.path.join(RECORDINGS_DIR, source_name))
            recordings_root = os.path.realpath(RECORDINGS_DIR)
            if os.path.commonpath([recordings_root, audio_path]) != recordings_root or not os.path.isfile(audio_path):
                return jsonify({"error": "Recording was not found in the archive."}), 404

        result = transcribe_audio_file(audio_path, request.form.get("language", "").strip())
        result["source"] = source_name
        return jsonify(result)
    except RuntimeError as error:
        return jsonify({"error": str(error)}), 503
    except Exception as error:
        log(f"Transcription failed for {source_name}: {error}")
        return jsonify({"error": "Could not read this audio. Check the file format and try again."}), 422
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass

# ==============================================================================
# MAIN ENTRYPOINT
# ==============================================================================
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="ESP32 INMP441 Audio Dashboard Backend")
    parser.add_argument("--esp-ip", type=str, default="10.89.248.138", help="ESP32 server IP address")
    parser.add_argument("--port", type=int, default=3333, help="ESP32 server TCP port (default 3333)")
    parser.add_argument("--flask-port", type=int, default=5000, help="Web dashboard port (default 5000)")
    parser.add_argument("--simulate", action="store_true", help="Explicitly force offline simulation mode")
    args = parser.parse_args()
    
    # 1. Refresh initial recording inventory
    update_recordings_list()
    
    # 2. Determine mode
    if args.simulate:
        state["simulate_mode"] = True
        state["forced_simulation"] = True
        log("Running in forced simulation mode.")
    else:
        # Start in simulation mode, and let tcp_receiver_worker dynamically switch to hardware when connected
        state["simulate_mode"] = True
        state["forced_simulation"] = False
        log(f"Starting receiver. Will search for ESP32 at {args.esp_ip}:{args.port} in the background...")
            
    # 3. Spin up concurrent background workers
    
    # Speaker Playback Thread
    t_play = threading.Thread(target=audio_playback_worker, daemon=True)
    t_play.start()
    
    # TCP Stream Receiver Thread (runs always; reconnects if ESP32 comes online)
    t_recv = threading.Thread(target=tcp_receiver_worker, args=(args.esp_ip, args.port), daemon=True)
    t_recv.start()
    
    # Synthetic Simulator Thread (processes signals when simulate_mode is True)
    t_sim = threading.Thread(target=simulation_worker, daemon=True)
    t_sim.start()
    
    # 4. Launch Flask Web Dashboard Server
    local_ip = get_local_ip()
    print("\n" + "="*80)
    print("  ESP32 REAL-TIME AUDIO MONITORING DASHBOARD IS READY!")
    print(f"  * Local PC Access:  http://127.0.0.1:{args.flask_port}")
    print(f"  * Multi-Device Access: http://{local_ip}:{args.flask_port}")
    print(f"  * Mode: DYNAMIC HARDWARE RECEIVER")
    print("="*80 + "\n")
    
    try:
        app.run(host="0.0.0.0", port=args.flask_port, debug=False, threaded=True)
    except KeyboardInterrupt:
        log("Shutting down servers...")
        sys.exit(0)