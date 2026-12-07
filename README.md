# AETHER-WAVE: Real-Time Audio Telemetry Dashboard

An advanced, low-latency, real-time audio monitoring dashboard combining an **ESP32**, **INMP441 I2S Microphone**, and an **IR Obstacle Sensor** with a multi-threaded Python processing backend and a highly polished glassmorphic web visualization system.

---

## System Architecture

```mermaid
graph TD
    ESP32[ESP32 Hardware] -- TCP Stream: Port 3333 <br> packet = 1B IR + 256B Audio --> PyClient[Python Multi-threaded Client]
    
    subgraph Python PC Receiver
        PyClient -- DC Offset Filter --> SignalProc[Signal Processing]
        SignalProc -- Gain Boost --> PlaybackQueue[Audio Playback Queue]
        SignalProc -- Wav Recorder --> WavFiles[(WAV Wave Archives)]
        PlaybackQueue -- sounddevice --> Speakers[PC Speaker Playback]
    end

    subgraph Flask Web App
        Flask[Flask Server: Host 0.0.0.0, Port 5000]
        Flask -- Serves Dashboard --> Dashboard[Web Browser UI]
        Dashboard -- Polls /data ~16Hz --> Flask
        Dashboard -- /set_gain?gain=x --> Flask
        Dashboard -- Native WAV Streaming --> WavFiles
    end
```

---

## Hardware Configuration

### 1. ESP32 Pin Connections

#### INMP441 I2S Microphone
* **WS / LRCL**  -> GPIO 15
* **SCK / BCLK** -> GPIO 14
* **SD / DATA**  -> GPIO 32
* **VCC**       -> 3.3V
* **GND**       -> GND

#### IR Obstacle Sensor
* **OUT / SIGNAL** -> GPIO 4
* **VCC**          -> 3.3V
* **GND**          -> GND

### 2. IR Sensor Tripping Logic
* **GPIO 4 returns `1`**: Object Detected (Obstacle present).
* **GPIO 4 returns `0`**: No Object (Path clear).

---

## Core Software Components

1. **ESP32 Firmware (`esp32_firmware/esp32_firmware.ino`)**:
   * Creates a TCP Server on port `3333` over local WiFi.
   * Samples 32-bit microphone data from the INMP441, decimating it to high-fidelity 16-bit PCM at 16000Hz mono.
   * Embeds the IR sensor status into Byte 0 of each packet, with the remaining 256 bytes housing 128 int16 audio samples.
   
2. **Python Client Receiver (`esp32_audio_receiver.py`)**:
   * Runs three concurrent threads:
     * **TCP Stream Thread**: Connects to the ESP32 server, reads exact 257-byte packets, separates IR values from PCM streams, applies real-time filtering, volume scaling, and dynamic clipping.
     * **Speaker Playback Thread**: Feeds processed PCM data to `sounddevice` to output incoming audio locally with minimal latency.
     * **Simulation Thread**: Generates fake telemetry (mixed sine wave and noise signals with scheduled IR sweeps) if offline simulation mode is forced or if the ESP32 is temporarily offline.
     * **WAV Recording Manager**: Automatically creates and writes `.wav` files inside the `recordings/` directory when the IR sensor trips high (IR=1), closing the file and registering it as a telemetry archive when the sensor goes low (IR=0).
   * **Flask Server**: Serves the UI dashboard and REST endpoints (`/data`, `/set_gain`, `/simulate_ir`, `/recordings/<file>`) on port `5000` supporting multi-device local network connections (`host='0.0.0.0'`).

3. **Web Dashboard UIs (`templates/index.html`, `static/style.css`, `static/main.js`)**:
   * Premium glassmorphic dark interface utilizing Google Fonts *Outfit* and *Inter*.
   * Beautiful canvas-based scrolling oscilloscope rendering glowing waveforms with phosphor sweep trails.
   * Neon visual indicator showing IR status (with pulsing radar ripples when objects are active).
   * Slider tool allowing dynamic adjustment of Python gain scaling in real-time.
   * Telemetry logs listing the latest 6 recording archives (with custom styled, browser-native HTML5 controls and bounce-equalizer animations).

### Speech-to-Text Workspace

The dashboard includes an offline transcription panel above the telemetry controls:

* **Audio file**: choose or drop an audio file, preview it beside the transcript, and save the result as a `.txt` file. The **Text** button on each archived WAV transcribes that recording directly.
* **Live audio**: select **Browser microphone** to capture short microphone chunks, or **ESP32 stream** to transcribe the incoming hardware PCM stream without requesting browser microphone access. The transcript updates as each chunk is processed.
* **Language**: choose a language or leave auto-detection enabled. Transcription uses `faster-whisper` on CPU and sends no audio to an external service.

The server looks for the local `faster-whisper-base` snapshot under `D:\voicebox\model\models--Systran--faster-whisper-base`. Set `FASTER_WHISPER_MODEL_PATH` to a different local model folder if needed. If the package or model is missing, the panel reports that status instead of downloading a model.

---

## Operating Instructions

### Prerequisites
Ensure Python is installed on your system. Install python libraries:
```bash
pip install -r requirements.txt
```

### 1. Launching in Simulation Mode (No Hardware Needed)
To test the web dashboard interface, audio visualizers, and WAV saving logic without having your ESP32 connected:
```bash
python esp32_audio_receiver.py --simulate
```
* Or simply launch `python esp32_audio_receiver.py`. If the program fails to ping the ESP32 at the default address, **it will automatically fall back to simulation mode**!

### 2. Launching with Connected Hardware
1. Upload the firmware inside `esp32_firmware/esp32_firmware.ino` to your ESP32.
2. Note down the ESP32's local IP address from the Arduino IDE Serial Monitor (e.g. `192.168.1.104`).
3. Boot the Python backend pointing to your ESP32 IP:
   ```bash
   python esp32_audio_receiver.py --esp-ip 192.168.1.104
   ```

### 3. Multi-Device Network Access
By default, the server boots on `0.0.0.0:5000` so other devices connected to the same local WiFi can monitor telemetry:
* **Local Host Access**: `http://127.0.0.1:5000`
* **Network Device Access**: `http://<YOUR_PC_IP>:5000` (e.g., `http://10.84.66.137:5000` - your console output will display this URL explicitly on startup).
* Ensure that your PC's firewall allows inbound connections on port `5000`.