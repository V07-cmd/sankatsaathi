/*
 * SankatSaathi Autonomous Drain Sensor Firmware
 * Hardware: ESP32 + JSN-SR04T waterproof ultrasonic distance sensor
 * Posts filtered water-level telemetry over TLS to POST /api/iot/drain/reading
 */
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

const char* WIFI_SSID = "YOUR_WIFI_SSID";
const char* WIFI_PASS = "YOUR_WIFI_PASSWORD";
const char* SERVER_URL = "https://your-sankatsaathi-host.example.com/api/iot/drain/reading";
const char* DEVICE_TOKEN = "YOUR_IOT_DEVICE_TOKEN";
const char* SENSOR_ID = "DRAIN-WARD14-01";
const float DRAIN_DEPTH_CM = 150.0;
const float SENSOR_LAT = 22.5867;
const float SENSOR_LNG = 88.4178;

// Paste your TLS root CA PEM certificate here for certificate verification
const char* ROOT_CA_PEM =
"-----BEGIN CERTIFICATE-----\n"
"REPLACE_WITH_SERVER_ROOT_CA_CERT\n"
"-----END CERTIFICATE-----\n";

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
  float valid[5];
  int count = 0;
  for (int i = 0; i < 5; i++) {
    float d = measureDistanceCm();
    // Discard timeout/invalid <= 0 readings before sorting so glitches don't skew median!
    if (d > 2.0 && d <= DRAIN_DEPTH_CM + 50.0) {
      valid[count++] = d;
    }
    delay(120);
  }
  if (count == 0) return -1;
  for (int i = 0; i < count; i++) {
    for (int j = i + 1; j < count; j++) {
      if (valid[j] < valid[i]) {
        float tmp = valid[i]; valid[i] = valid[j]; valid[j] = tmp;
      }
    }
  }
  return valid[count / 2];
}

void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    delay(500);
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  ensureWifi();
}

void loop() {
  ensureWifi();
  float distCm = readMedianDistanceCm();
  if (distCm > 0 && WiFi.status() == WL_CONNECTED) {
    float waterLevelCm = max(0.0f, DRAIN_DEPTH_CM - distCm);
    WiFiClientSecure client;
    client.setCACert(ROOT_CA_PEM);
    HTTPClient http;
    if (http.begin(client, SERVER_URL)) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("x-device-token", DEVICE_TOKEN);
      String body = String("{\"sensor_id\":\"") + SENSOR_ID +
                    "\",\"water_level_cm\":" + String(waterLevelCm, 1) +
                    ",\"drain_depth_cm\":" + String(DRAIN_DEPTH_CM, 1) +
                    ",\"lat\":" + String(SENSOR_LAT, 5) +
                    ",\"lng\":" + String(SENSOR_LNG, 5) +
                    ",\"is_simulated\":false" +
                    ",\"area_key\":\"salt lake\",\"location_label\":\"Block B Drain, Salt Lake\"}";
      int code = http.POST(body);
      Serial.printf("[DRAIN] POST status=%d water=%.1fcm\n", code, waterLevelCm);
      http.end();
    }
  }
  delay(60000);
}
