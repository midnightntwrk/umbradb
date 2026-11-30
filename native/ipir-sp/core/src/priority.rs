//! A thread's scheduling priority: lowered on the build pool's threads, and read back as the system holds it.
//!
//! - Linux: the thread's nice value, set with `setpriority` on the thread's id (which changes that thread only) to
//!   [`BUILD_NICE`], unless the thread's nice value is higher already. Lowering a priority needs no privilege.
//! - macOS: the thread's QoS class, set to utility. A thread's nice value cannot be set alone there.
//! - Elsewhere nothing is changed and nothing is read.
//!
//! `unsafe` code, as in the native backends' modules (`metal`, `cuda`) only: each block is one call of the C library
//! through `libc`.

#![allow(unsafe_code)]

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};

/// The nice value of the build pool's threads on Linux.
pub const BUILD_NICE: i32 = 10;

/// A thread's priority as the system reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    /// Linux: the thread's nice value, from -20 to 19; the higher, the less it runs beside others.
    Nice(i32),
    /// macOS: the thread's QoS class (the value of `qos_class_t`) and its priority relative to the class.
    Qos { class: u32, relative: i32 },
    /// A system where this crate neither sets nor reads a thread's priority, or a read the system refused.
    Unknown,
}

impl fmt::Display for Priority {
    /// `nice 10`, `qos utility`, `qos default`, …, or `unknown`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Priority::Nice(nice) => write!(f, "nice {nice}"),
            Priority::Qos { class, relative } => {
                match class {
                    0x21 => f.write_str("qos user-interactive")?,
                    0x19 => f.write_str("qos user-initiated")?,
                    0x15 => f.write_str("qos default")?,
                    0x11 => f.write_str("qos utility")?,
                    0x09 => f.write_str("qos background")?,
                    0x05 => f.write_str("qos maintenance")?,
                    0x00 => f.write_str("qos unspecified")?,
                    other => write!(f, "qos 0x{other:02x}")?,
                }
                if relative != 0 {
                    write!(f, " {relative:+}")?;
                }
                Ok(())
            }
            Priority::Unknown => f.write_str("unknown"),
        }
    }
}

/// Set by [`refuse_lowering`]: every later lowering fails.
static REFUSED: AtomicBool = AtomicBool::new(false);

/// For tests only ([`crate::pools::refuse_lowering`]): every later [`lower_current_thread`] fails, as on a system that
/// refuses it.
pub(crate) fn refuse_lowering() {
    REFUSED.store(true, Ordering::SeqCst);
}

/// Lowers the calling thread's priority for background work: `Ok(true)` when it is lowered (or was lower already),
/// `Ok(false)` on a system where this crate changes nothing, `Err` with the system's reason when it refused.
pub(crate) fn lower_current_thread() -> Result<bool, String> {
    if REFUSED.load(Ordering::SeqCst) {
        return Err("refused, for a test".to_string());
    }
    imp::lower()
}

/// The calling thread's priority, as the system reports it now.
pub fn thread_priority() -> Priority {
    imp::current()
}

/// Sets the calling thread's priority to the process's own, whatever thread started it: on macOS the default QoS class;
/// on Linux the nice value of the process's main thread when the thread's is higher (raising a priority back needs a
/// privilege the process may not have, so a thread that must run at the process's priority is better started by a
/// thread that has it: [`crate::pools::spawn_at_process_priority`]). `Err` with the system's reason when it refused.
pub(crate) fn run_at_process_priority() -> Result<(), String> {
    imp::to_process()
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{Priority, BUILD_NICE};
    use std::io;

    /// The calling thread's id, which `setpriority` and `getpriority` take with `PRIO_PROCESS` to name one thread.
    fn thread_id() -> libc::id_t {
        // SAFETY: the system call `gettid` takes no argument, cannot fail and returns the calling thread's id.
        let id = unsafe { libc::syscall(libc::SYS_gettid) };
        id as libc::id_t
    }

    /// The calling thread's nice value.
    fn nice() -> io::Result<i32> {
        let id = thread_id();
        // `getpriority` returns -1 both for nice -1 and on failure; errno, cleared first, tells them apart.
        // SAFETY: `__errno_location` returns the address of the calling thread's errno, valid while the thread lives.
        unsafe { *libc::__errno_location() = 0 };
        // SAFETY: `getpriority` reads the nice value of the thread `id`; it takes no pointer.
        let nice = unsafe { libc::getpriority(libc::PRIO_PROCESS, id) };
        if nice == -1 {
            let error = io::Error::last_os_error();
            if error.raw_os_error().unwrap_or(0) != 0 {
                return Err(error);
            }
        }
        Ok(nice)
    }

    pub(super) fn lower() -> Result<bool, String> {
        let now = nice().map_err(|e| format!("getpriority: {e}"))?;
        if now >= BUILD_NICE {
            return Ok(true);
        }
        // SAFETY: `setpriority` sets the nice value of the thread `thread_id()` only; it takes no pointer.
        if unsafe { libc::setpriority(libc::PRIO_PROCESS, thread_id(), BUILD_NICE) } != 0 {
            return Err(format!("setpriority: {}", io::Error::last_os_error()));
        }
        Ok(true)
    }

    pub(super) fn current() -> Priority {
        nice().map_or(Priority::Unknown, Priority::Nice)
    }

    pub(super) fn to_process() -> Result<(), String> {
        // `getpriority` with the process's id reads the nice value of its main thread, whose thread id it is.
        // SAFETY: `getpid` takes no argument and cannot fail.
        let main = unsafe { libc::getpid() } as libc::id_t;
        // SAFETY: `__errno_location` returns the address of the calling thread's errno, valid while the thread lives.
        unsafe { *libc::__errno_location() = 0 };
        // SAFETY: `getpriority` reads the nice value of the thread `main`; it takes no pointer.
        let process = unsafe { libc::getpriority(libc::PRIO_PROCESS, main) };
        if process == -1 && io::Error::last_os_error().raw_os_error().unwrap_or(0) != 0 {
            return Err(format!("getpriority: {}", io::Error::last_os_error()));
        }
        let now = nice().map_err(|e| format!("getpriority: {e}"))?;
        if now <= process {
            return Ok(());
        }
        // SAFETY: `setpriority` sets the nice value of the thread `thread_id()` only; it takes no pointer.
        if unsafe { libc::setpriority(libc::PRIO_PROCESS, thread_id(), process) } != 0 {
            return Err(format!("setpriority: {}", io::Error::last_os_error()));
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::Priority;
    use std::io;

    pub(super) fn lower() -> Result<bool, String> {
        // SAFETY: sets the calling thread's own QoS class; it takes no pointer.
        let status =
            unsafe { libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0) };
        if status != 0 {
            return Err(format!(
                "pthread_set_qos_class_self_np: {}",
                io::Error::from_raw_os_error(status)
            ));
        }
        Ok(true)
    }

    pub(super) fn current() -> Priority {
        let (mut class, mut relative): (u32, libc::c_int) = (0, 0);
        // SAFETY: `pthread_self` names the calling thread, alive during the call; the two pointers are to this frame's
        // locals, which the call writes: a 32-bit class (read as a `u32`, so that a class `libc`'s enum lacks is no
        // invalid value) and an int.
        let status = unsafe {
            libc::pthread_get_qos_class_np(
                libc::pthread_self(),
                (&raw mut class).cast::<libc::qos_class_t>(),
                &raw mut relative,
            )
        };
        if status != 0 {
            return Priority::Unknown;
        }
        Priority::Qos { class, relative }
    }

    pub(super) fn to_process() -> Result<(), String> {
        // SAFETY: sets the calling thread's own QoS class; it takes no pointer.
        let status =
            unsafe { libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_DEFAULT, 0) };
        if status != 0 {
            return Err(format!(
                "pthread_set_qos_class_self_np: {}",
                io::Error::from_raw_os_error(status)
            ));
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod imp {
    use super::Priority;

    pub(super) fn lower() -> Result<bool, String> {
        Ok(false)
    }

    pub(super) fn current() -> Priority {
        Priority::Unknown
    }

    pub(super) fn to_process() -> Result<(), String> {
        Ok(())
    }
}
