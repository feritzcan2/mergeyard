#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub memory: u32,
    pub cpu: u32,
    pub exclusive: bool,
}
#[derive(Clone, Copy)]
pub struct Limits {
    pub memory: u32,
    pub cpu: u32,
}
impl Limits {
    pub fn job(self, peak_mib: u32, exclusive: bool) -> Budget {
        let memory = if exclusive || peak_mib == 0 {
            self.memory
        } else {
            (peak_mib.saturating_mul(3) / 2).clamp(2048.min(self.memory), self.memory)
        };
        Budget {
            memory,
            cpu: memory.div_ceil(2048).min(self.cpu),
            exclusive,
        }
    }
}
pub fn host_slots(ram_gib: u32, cores: u32) -> usize {
    let reserved = ram_gib.div_ceil(4).max(4);
    (ram_gib.saturating_sub(reserved) / 8).min(cores.div_ceil(4)) as usize
}
impl Limits {
    pub fn available(self, active: &[Budget], next: Budget, limit: u32) -> bool {
        if active.is_empty() {
            return true;
        }
        if next.exclusive || active.iter().any(|b| b.exclusive) || active.len() >= limit as usize {
            return false;
        }
        active.iter().map(|b| b.memory).sum::<u32>() + next.memory <= self.memory
            && active.iter().map(|b| b.cpu).sum::<u32>() + next.cpu <= self.cpu
    }
}
#[cfg(test)]
mod test {
    use super::*;
    #[test]
    fn memory_and_concurrency() {
        assert_eq!(host_slots(16, 10), 1);
        assert_eq!(host_slots(32, 12), 3);
        assert_eq!(host_slots(8, 4), 0);
        let limits = Limits {
            memory: 6144,
            cpu: 3,
        };
        let small = limits.job(1024, false);
        let unknown = limits.job(0, false);
        assert!(limits.available(&[small, small], small, 3));
        assert!(!limits.available(&[small, small], small, 2));
        assert!(!limits.available(&[small, small, small], small, 3));
        assert!(!limits.available(&[unknown], small, 3));
        assert!(!limits.available(&[small], limits.job(1, true), 3));
    }
}
