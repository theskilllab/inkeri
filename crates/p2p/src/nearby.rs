//! Finding a person's own devices on the same network, without the internet.
//!
//! A paired device announces itself with multicast DNS (Bonjour), and looks
//! for the names its other devices would announce. What it finds is only a
//! hint of where to dial: the connection itself still proves which device
//! answered.
//!
//! Anyone on the network can read an announcement, so it says nothing. The
//! name is made from the pairing secret, the device and the day. Only devices
//! that have the secret know whose it is, and tomorrow's cannot be linked to
//! today's.
//!
//! On Apple's systems this goes through the system's own service. An app on
//! an iPhone or iPad may not send multicast itself without a permission that
//! Apple grants case by case; the service needs only the person's consent.

use std::net::SocketAddr;

use tokio::sync::mpsc;

/// The type of the service. `Info.plist` names it too.
const SERVICE: &str = "_inkeri._udp";

/// An announcement that was seen.
#[derive(Debug, Clone)]
pub(crate) struct Found {
    pub name: String,
    pub addresses: Vec<SocketAddr>,
}

/// The day a name is good for, counted from 1970.
pub(crate) fn day(seconds: u64) -> u64 {
    seconds / (24 * 60 * 60)
}

/// What `device` announces on `day` among the devices that share `secret`.
pub(crate) fn name(secret: &str, device: &str, day: u64) -> String {
    let key = blake3::derive_key("inkeri nearby v1", secret.as_bytes());
    let mut hasher = blake3::Hasher::new_keyed(&key);
    hasher.update(device.as_bytes());
    hasher.update(&day.to_le_bytes());
    hasher.finalize().to_hex()[..32].to_owned()
}

/// Announces `name` at `port` and reports every announcement there is, this
/// one included, until the returned value is dropped. `found` is closed when
/// it stops working.
pub(crate) fn start(
    name: &str,
    port: u16,
    found: mpsc::Sender<Found>,
) -> Result<system::Running, String> {
    system::start(name, port, found)
}

#[cfg(not(target_vendor = "apple"))]
mod system {
    use std::net::SocketAddr;

    use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
    use tokio::sync::mpsc;

    use super::{Found, SERVICE};

    pub(crate) struct Running {
        daemon: ServiceDaemon,
    }

    impl Drop for Running {
        fn drop(&mut self) {
            // Also says goodbye for what was announced.
            let _ = self.daemon.shutdown();
        }
    }

    pub(crate) fn start(
        name: &str,
        port: u16,
        found: mpsc::Sender<Found>,
    ) -> Result<Running, String> {
        let text = |error: mdns_sd::Error| error.to_string();
        let running = Running {
            daemon: ServiceDaemon::new().map_err(text)?,
        };
        let service = format!("{SERVICE}.local.");
        // Not the computer's own name, which would say whose it is.
        let host = format!("{name}.local.");
        let none: &[(&str, &str)] = &[];
        let info = ServiceInfo::new(&service, name, &host, "", port, none)
            .map_err(text)?
            .enable_addr_auto();
        let events = running.daemon.browse(&service).map_err(text)?;
        running.daemon.register(info).map_err(text)?;
        tokio::spawn(async move {
            while let Ok(event) = events.recv_async().await {
                let ServiceEvent::ServiceResolved(service) = event else {
                    continue;
                };
                let Some((name, _)) = service.get_fullname().split_once('.') else {
                    continue;
                };
                let seen = Found {
                    name: name.to_owned(),
                    addresses: service
                        .get_addresses_v4()
                        .into_iter()
                        .map(|ip| SocketAddr::new(ip.into(), service.get_port()))
                        .collect(),
                };
                if found.send(seen).await.is_err() {
                    break;
                }
            }
        });
        Ok(running)
    }
}

#[cfg(target_vendor = "apple")]
mod system {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use astro_dnssd::{BrowseError, DNSServiceBuilder, ServiceBrowserBuilder, ServiceEventType};
    use tokio::sync::mpsc;

    use super::{Found, SERVICE};

    /// How often the waiting thread looks whether it should stop.
    const TURN: Duration = Duration::from_millis(500);
    const RESOLVE_TIME: Duration = Duration::from_secs(5);

    pub(crate) struct Running {
        stop: Arc<AtomicBool>,
    }

    impl Drop for Running {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
        }
    }

    pub(crate) fn start(
        name: &str,
        port: u16,
        found: mpsc::Sender<Found>,
    ) -> Result<Running, String> {
        let running = Running {
            stop: Arc::default(),
        };
        let stop = running.stop.clone();
        let service = DNSServiceBuilder::new(SERVICE, port).with_name(name);
        // The service answers in its own time, so it gets a thread. `found`
        // is closed when the thread ends: the system drops the connection
        // while an iPhone sleeps, and refuses one without the person's
        // consent.
        std::thread::Builder::new()
            .name("nearby".to_owned())
            .spawn(move || {
                let Ok(announced) = service.register() else {
                    return;
                };
                let Ok(browser) = ServiceBrowserBuilder::new(SERVICE).browse() else {
                    return;
                };
                while !stop.load(Ordering::Relaxed) && announced.is_alive() {
                    let service = match browser.recv_timeout(TURN) {
                        Ok(service) => service,
                        Err(BrowseError::Timeout) => continue,
                        Err(_) => return,
                    };
                    if service.event_type != ServiceEventType::Added || service.port == 0 {
                        continue;
                    }
                    let Ok(addresses) = service.resolve_socket_addrs(RESOLVE_TIME) else {
                        continue;
                    };
                    let seen = Found {
                        name: service.name,
                        addresses: addresses
                            .into_iter()
                            .filter(std::net::SocketAddr::is_ipv4)
                            .collect(),
                    };
                    if found.blocking_send(seen).is_err() {
                        return;
                    }
                }
            })
            .map_err(|error| error.to_string())?;
        Ok(running)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn a_name_changes_with_the_secret_the_device_and_the_day() {
        let one = name("secret", "device", 7);
        assert_eq!(one, name("secret", "device", 7));
        assert_eq!(one.len(), 32);
        for other in [
            name("other", "device", 7),
            name("secret", "another", 7),
            name("secret", "device", 8),
        ] {
            assert_ne!(one, other);
        }
    }

    /// Needs a network that carries multicast, which not every machine that
    /// runs the tests has: `cargo test -p inkeri-p2p nearby -- --ignored`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs multicast"]
    async fn two_devices_see_each_others_announcements() {
        let (a_found, mut a_seen) = mpsc::channel(16);
        let (b_found, mut b_seen) = mpsc::channel(16);
        let run = std::process::id().to_string();
        let (a, b) = (name(&run, "a", 1), name(&run, "b", 1));
        let first = start(&a, 4001, a_found).unwrap();
        let second = start(&b, 4002, b_found).unwrap();
        for (seen, wanted, port) in [(&mut a_seen, &b, 4002), (&mut b_seen, &a, 4001)] {
            let there = async {
                loop {
                    let found = seen.recv().await.expect("it keeps looking");
                    if found.name == *wanted && !found.addresses.is_empty() {
                        break found;
                    }
                }
            };
            let found = tokio::time::timeout(Duration::from_secs(20), there)
                .await
                .expect("the other is seen");
            assert!(found.addresses.iter().all(|address| address.port() == port));
        }
        drop((first, second));
    }
}
