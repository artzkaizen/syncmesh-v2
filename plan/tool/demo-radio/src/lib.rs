//! A radio driver as somebody would write it: a native thread owns the hardware (here a UDP socket),
//! and five C functions are all the other side sees. `noise` loses that share of packets.
use std::collections::VecDeque;
use std::net::UdpSocket;
use std::sync::{Arc, Mutex, atomic::{AtomicBool, AtomicU32, Ordering}};

pub struct Radio { socket: UdpSocket, heard: Arc<Mutex<VecDeque<(u16, Vec<u8>)>>>, noise: AtomicU32, rng: AtomicU32, off: Arc<AtomicBool> }

#[no_mangle]
pub extern "C" fn radio_open(port: u16) -> *mut Radio {
    let Ok(socket) = UdpSocket::bind(("127.0.0.1", port)) else { return std::ptr::null_mut() };
    let heard = Arc::new(Mutex::new(VecDeque::new()));
    let off = Arc::new(AtomicBool::new(false));
    let (reader, queue, stop) = (socket.try_clone().unwrap(), heard.clone(), off.clone());
    reader.set_read_timeout(Some(std::time::Duration::from_millis(50))).unwrap();
    std::thread::spawn(move || {
        let mut buf = [0u8; 2048];
        while !stop.load(Ordering::Relaxed) {
            if let Ok((n, from)) = reader.recv_from(&mut buf) {
                let mut q = queue.lock().unwrap();
                if q.len() < 8192 { q.push_back((from.port(), buf[..n].to_vec())); }
            }
        }
    });
    Box::into_raw(Box::new(Radio { socket, heard, noise: AtomicU32::new(0), rng: AtomicU32::new(port as u32 | 1), off }))
}
/// # Safety: `radio` came from `radio_open`; `bytes` holds `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn radio_send(radio: *mut Radio, to: u16, bytes: *const u8, len: usize) -> bool {
    let r = &*radio;
    let mut x = r.rng.load(Ordering::Relaxed); x ^= x << 13; x ^= x >> 17; x ^= x << 5; r.rng.store(x, Ordering::Relaxed);
    if x % 1000 < r.noise.load(Ordering::Relaxed) { return true } // lost in the air: the sender is not told
    r.socket.send_to(std::slice::from_raw_parts(bytes, len), ("127.0.0.1", to)).is_ok()
}
/// Everything that came in since, in one crossing: `[u16 from][u16 len][bytes]` after each other.
/// # Safety: `out` has room for `room` bytes.
#[no_mangle]
pub unsafe extern "C" fn radio_take(radio: *mut Radio, out: *mut u8, room: usize) -> usize {
    let mut q = (*radio).heard.lock().unwrap();
    let out = std::slice::from_raw_parts_mut(out, room);
    let mut at = 0;
    while let Some((_, b)) = q.front() {
        if at + 4 + b.len() > room { break }
        let (from, b) = q.pop_front().unwrap();
        out[at..at + 2].copy_from_slice(&from.to_le_bytes());
        out[at + 2..at + 4].copy_from_slice(&(b.len() as u16).to_le_bytes());
        out[at + 4..at + 4 + b.len()].copy_from_slice(&b);
        at += 4 + b.len();
    }
    at
}
/// # Safety: as above.
#[no_mangle]
pub unsafe extern "C" fn radio_noise(radio: *mut Radio, per_thousand: u32) { (*radio).noise.store(per_thousand, Ordering::Relaxed) }
/// # Safety: as above; not used after.
#[no_mangle]
pub unsafe extern "C" fn radio_close(radio: *mut Radio) { (*radio).off.store(true, Ordering::Relaxed); drop(Box::from_raw(radio)) }
