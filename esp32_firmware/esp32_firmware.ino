#include <WiFi.h>
#include <driver/i2s.h>

// =====================================
// WIFI CONFIGURATION
// =====================================
const char* ssid = "project";
const char* password = "projectp";

// =====================================
// TCP SERVER (Port 3333)
// =====================================
WiFiServer server(3333);
WiFiClient client;

// =====================================
// IR SENSOR (GPIO4)
// =====================================
#define IR_PIN 4

// =====================================
// INMP441 I2S CONNECTIONS
// =====================================
#define I2S_WS   15
#define I2S_SD   32
#define I2S_SCK  14

// =====================================
// AUDIO CONFIGURATION
// =====================================
#define SAMPLE_RATE 16000

int32_t rawBuffer[128];
int16_t pcmBuffer[128];

uint8_t packet[257];

// =====================================
// I2S DRIVER SETUP
// =====================================
void setupI2S()
{
    i2s_config_t config =
    {
        .mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX),
        .sample_rate = SAMPLE_RATE,
        .bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT,
        .channel_format = I2S_CHANNEL_FMT_ONLY_RIGHT,
        .communication_format = I2S_COMM_FORMAT_I2S,
        .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
        .dma_buf_count = 8,
        .dma_buf_len = 64,
        .use_apll = false,
        .tx_desc_auto_clear = false,
        .fixed_mclk = 0
    };

    i2s_pin_config_t pins =
    {
        .bck_io_num = I2S_SCK,
        .ws_io_num = I2S_WS,
        .data_out_num = I2S_PIN_NO_CHANGE,
        .data_in_num = I2S_SD
    };

    i2s_driver_install(I2S_NUM_0, &config, 0, NULL);
    i2s_set_pin(I2S_NUM_0, &pins);
    i2s_zero_dma_buffer(I2S_NUM_0);
}

// =====================================
// ARDUINO SETUP
// =====================================
void setup()
{
    Serial.begin(115200);

    pinMode(IR_PIN, INPUT);

    setupI2S();

    WiFi.begin(ssid, password);

    Serial.println();
    Serial.println("CONNECTING TO WIFI");

    while (WiFi.status() != WL_CONNECTED)
    {
        delay(500);
        Serial.print(".");
    }

    Serial.println();
    Serial.println("CONNECTED");

    Serial.print("IP: ");
    Serial.println(WiFi.localIP());

    server.begin();
    Serial.println("TCP SERVER READY ON PORT 3333");
}

// =====================================
// MAIN LOOP
// =====================================
void loop()
{
    if (!client || !client.connected())
    {
        client.stop();
        client = server.available();
        delay(1);
        return;
    }

    size_t bytesRead = 0;
    i2s_read(
        I2S_NUM_0,
        rawBuffer,
        sizeof(rawBuffer),
        &bytesRead,
        portMAX_DELAY
    );

    if (bytesRead == 0)
    {
        return;
    }

    // Convert 32-bit microphone raw samples to 16-bit PCM (shifted by 14)
    for (int i = 0; i < 128; i++)
    {
        pcmBuffer[i] = rawBuffer[i] >> 14;
    }

    // Read IR status (0 = No Object, 1 = Object Detected)
    uint8_t ir = digitalRead(IR_PIN);

    // Byte 0: IR status
    packet[0] = ir;

    // Bytes 1-256: 128 samples of int16_t PCM audio
    memcpy(&packet[1], pcmBuffer, 256);

    // Send packet over TCP
    client.write(packet, 257);

    // Occasional debug print
    static uint32_t t = 0;
    if (millis() - t > 1000)
    {
        t = millis();
        Serial.print("IR = ");
        Serial.println(ir);
    }
}