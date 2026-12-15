//! Coalesced change notifications. A pushed registry (card #979) is handed
//! over whole; a long-poll change only says "read again". Consumers decide
//! when to apply either, so a watch snapshot never races a newer foreground
//! mutation receipt into the UI.
use super::{Error, LocalDaemon, MachineWatchCancellation, SavedMachineRegistry, WorkerError};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, mpsc},
    thread,
    time::Duration,
};

/// `Ok(Some(registry))`: the daemon pushed it. `Ok(None)`: it changed; read it.
pub type MachineWatchNotice = Result<Option<SavedMachineRegistry>, Error>;
type Mailbox = Arc<Mutex<Option<MachineWatchNotice>>>;
pub struct MachineWatchWorker {
    cancellation: MachineWatchCancellation,
    mailbox: Mailbox,
    thread: thread::Thread,
    finished: mpsc::Receiver<()>,
}
/// Keeps a failure until it is observed, even if recovery follows it.
fn deliver(output: &Mailbox, notice: MachineWatchNotice, wake: &impl Fn()) -> bool {
    let Ok(mut slot) = output.lock() else {
        return false;
    };
    if !matches!(*slot, Some(Err(_))) {
        *slot = Some(notice);
    }
    drop(slot);
    wake();
    true
}
impl MachineWatchWorker {
    pub fn spawn(record: PathBuf, wake: impl Fn() + Send + 'static) -> Result<Self, WorkerError> {
        let cancellation = MachineWatchCancellation::default();
        let stop = cancellation.clone();
        let mailbox: Mailbox = Arc::new(Mutex::new(None));
        let output = mailbox.clone();
        let (finished, done) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("tmux-registry-watch".into())
            .spawn(move || {
                let mut daemon: Option<Arc<LocalDaemon>> = None;
                let mut revision: Option<String> = None;
                let mut failed = false;
                // This daemon granted no `machines` push: long-poll it.
                let mut long_poll = false;
                let mut open = true;
                while open && stop.check().is_ok() {
                    let result = (|| {
                        if daemon.is_none() {
                            daemon = Some(Arc::new(LocalDaemon::discover(&record)?));
                            long_poll = false;
                        }
                        let owner = daemon.as_ref().ok_or(Error::Retired)?;
                        if !long_poll {
                            owner.push_saved_machines(&stop, |update| {
                                failed = false;
                                if revision.as_deref() != Some(update.revision.as_str()) {
                                    revision = Some(update.revision);
                                    open &= deliver(&output, Ok(update.registry), &wake);
                                }
                            })?;
                            long_poll = true;
                        }
                        owner.watch_saved_machines(revision.as_deref(), &stop)
                    })();
                    if stop.check().is_err() || !open {
                        break;
                    }
                    let notice = match result {
                        Ok(update) => {
                            failed = false;
                            let changed = update.registry.is_some();
                            revision = Some(update.revision);
                            changed.then_some(Ok(None))
                        }
                        Err(error) => {
                            daemon = None;
                            revision = None;
                            let notify = !failed;
                            failed = true;
                            notify.then_some(Err(error))
                        }
                    };
                    if let Some(notice) = notice
                        && !deliver(&output, notice, &wake)
                    {
                        break;
                    }
                    if failed {
                        thread::park_timeout(Duration::from_secs(1));
                    }
                }
                let _ = finished.send(());
            })
            .map_err(WorkerError::Spawn)?;
        Ok(Self {
            cancellation,
            mailbox,
            thread: worker.thread().clone(),
            finished: done,
        })
    }
    pub fn poll(&self) -> Result<Option<MachineWatchNotice>, WorkerError> {
        Ok(self.mailbox.lock().map_err(|_| WorkerError::Closed)?.take())
    }
    pub fn cancel(&self) {
        self.cancellation.cancel();
        self.thread.unpark();
    }
    /// Background shutdown only. Discovery/connect are individually bounded;
    /// the longer watch itself is interrupted by shutting down its exact socket.
    pub fn shutdown(&self) -> Result<(), Error> {
        self.cancel();
        match self.finished.recv_timeout(Duration::from_secs(8)) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(Error::Retired),
        }
    }
}
impl Drop for MachineWatchWorker {
    fn drop(&mut self) {
        self.cancel();
    }
}

#[cfg(all(test, unix))]
#[path = "machine_watch_worker_tests.rs"]
mod tests;
impl MachineWatchWorker {
    /// A worker with no thread whose mailbox holds `notice`. For callers'
    /// tests.
    #[doc(hidden)]
    pub fn detached(notice: MachineWatchNotice) -> Self {
        let (_, finished) = mpsc::sync_channel(1);
        Self {
            cancellation: MachineWatchCancellation::default(),
            mailbox: Arc::new(Mutex::new(Some(notice))),
            thread: thread::current(),
            finished,
        }
    }
}
