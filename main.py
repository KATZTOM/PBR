import socket
import time
import threading
import re
from queue import Queue
import pyautogui
import pyperclip

pyautogui.PAUSE = 0.005  # Instant paste execution

HOST = '0.0.0.0'
PORT = 5789
FILE_PATH = r'C:\AI Project\PO tracker\serials.txt'
INACTIVITY_TIMEOUT = 10.0  # Seconds of silence to trigger auto-reset

tag_queue = Queue()
seen_tags = set()
last_scan_time = time.time()
lock = threading.Lock()

# Reset backup file on script start
with open(FILE_PATH, 'w') as f:
    pass

def push_worker():
    """Pastes queued tags instantly into Fishbowl using Ctrl+V + Enter."""
    while True:
        tag = tag_queue.get()
        pyperclip.copy(tag)
        pyautogui.hotkey('ctrl', 'v')
        pyautogui.press('enter')
        time.sleep(0.01)  # 10ms UI refresh delay
        print(f"Pasted: {tag} (Queue remaining: {tag_queue.qsize()})")
        tag_queue.task_done()

def watchdog_worker():
    """Resets tag memory after 10s of silence without clearing the serials log."""
    global last_scan_time
    while True:
        time.sleep(0.5)
        with lock:
            if seen_tags and (time.time() - last_scan_time > INACTIVITY_TIMEOUT) and tag_queue.empty():
                print(f"\n[RESET] {INACTIVITY_TIMEOUT}s pause detected. Memory cleared for next PO batch.\n")
                seen_tags.clear()

def extract_tags(raw_text):
    """Slices all continuous network data into clean 24-character EPC tags."""
    cleaned_raw = raw_text.replace('*BEGIN*', '').replace('*END*', '').upper()
    hex_blocks = re.findall(r'[A-F0-9]+', cleaned_raw)
    
    extracted = []
    for block in hex_blocks:
        # Slices continuous payloads into exact 24-character serial chunks
        while len(block) >= 24:
            extracted.append(block[:24])
            block = block[24:]
    return extracted

def start_server():
    global last_scan_time
    
    threading.Thread(target=push_worker, daemon=True).start()
    threading.Thread(target=watchdog_worker, daemon=True).start()

    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((HOST, PORT))
    server.listen(128)
    server.settimeout(1.0)  # Non-blocking timeout for clean Ctrl+C exiting

    print("==================================================")
    print(f" RFID Receiver Active on Port {PORT}")
    print(" Speed: Fast Clipboard Pasting (Ctrl+V)")
    print(f" Memory: Auto-reset after {INACTIVITY_TIMEOUT}s of silence")
    print(" Stop: Ctrl+C cleanly enabled")
    print(" Focus cursor in Fishbowl's Serial Number field")
    print("==================================================")

    try:
        while True:
            try:
                client, addr = server.accept()
            except socket.timeout:
                continue  # Keeps main thread active to catch Ctrl+C interrupt

            raw_data = client.recv(4096).decode('utf-8', errors='ignore')
            client.close()

            if raw_data:
                tags = extract_tags(raw_data)
                with lock:
                    last_scan_time = time.time()
                    for tag in tags:
                        if tag not in seen_tags:
                            seen_tags.add(tag)
                            with open(FILE_PATH, 'a') as f:
                                f.write(tag + '\n')
                            tag_queue.put(tag)
                            print(f"Queued ({len(seen_tags)}): {tag}")

    except KeyboardInterrupt:
        print("\n[SUCCESS] Server stopped cleanly via Ctrl+C.")
    finally:
        server.close()

if __name__ == '__main__':
    start_server()