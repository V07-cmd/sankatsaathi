/*
 * SankatSaathi Autonomous Drain Sensor Firmware
 * Hardware: ESP32 + JSN-SR04T waterproof ultrasonic distance sensor
 * Posts filtered water-level telemetry to POST /api/iot/drain/reading
 */
#include <WiFi.h>
#include <HTTPClient.h>

const char* WIFI_SSID = "YOUR_WIFI_SSID";
const char* WIFI_PASS = "YOUR_WIFI_PASSWORD";
const char* SERVER_URL = "https://your-sankatsaathi-host.example.com/api/iot/drain/reading";
const char* DEVICE_TOKEN = "YOUR_IOT_DEVICE_TOKEN";
const char* SENSOR_ID = "DRAIN-WARD14-01";
const float DRAIN_DEPTH_CM = 150.0;

const int TRIG_PIN = 5;
const int ECHO_PIN = 18;

float measureDistanceCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  long duration = pulseIn(ECHO_PIN, HIGH, 30000);
  if (duration == 0) return -1;
  return duration * 0.0343 / 2.0;
}

float readMedianDistanceCm() {
  float samples[5];
  for (int i = 0; i < 5; i++) {
    samples[i] = measureDistanceCm();
    delay(120);
  }
  for (int i = 0; i < 5; i++) {
    for (int j = i + 1; j < 5; j++) {
      if (samples[j] < samples[i]) {
        float tmp = samples[i]; samples[i] = samples[j]; samples[j] = tmp;
      }
    }
  }
  return samples[2];
}

void setup() {
  Serial.begin(115200);
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(500);
}

void loop() {
  float distCm = readMedianDistanceCm();
  if (distCm > 0 && WiFi.status() == WL_CONNECTED) {
    float waterLevelCm = max(0.0f, DRAIN_DEPTH_CM - distCm);
    HTTPClient http;
    http.begin(SERVER_URL);
    http.addHeader("Content-Type", "application/json");
    http.addHeader("x-device-token", DEVICE_TOKEN);
    String body = String("{\"sensor_id\":\"") + SENSOR_ID +
                  "\",\"water_level_cm\":" + String(waterLevelCm, 1) +
                  ",\"drain_depth_cm\":" + String(DRAIN_DEPTH_CM, 1) +
                  ",\"area_key\":\"salt lake\",\"location_label\":\"Block B Drain, Salt Lake\"}";
    http.POST(body);
    http.end();
  }
  delay(60000); // Send heartbeat every 60s
}
