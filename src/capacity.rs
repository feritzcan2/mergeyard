#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub memory: u32,
    pub cpu: u32,
    pub exclusive: bool,
}
impl Budget {
    pub fn job(peak_mib: u32, exclusive: bool) -> Self {
        let memory = if exclusive || peak_mib == 0 {
            6144
        } else {
            (peak_mib.saturating_mul(3) / 2).clamp(2048, 6144)
        };
        Self {
            memory,
            cpu: memory.div_ceil(2048),
            exclusive,
        }
    }
}
pub fn host_slots(ram_gib: u32, cores: u32) -> usize {
    let reserved = ram_gib.div_ceil(4).max(4);
    (ram_gib.saturating_sub(reserved) / 8).min(cores.div_ceil(4)) as usize
}
pub fn available(active: &[Budget], next: Budget, limit: u32) -> bool {
    if active.is_empty() {
        return true;
    }
    if next.exclusive || active.iter().any(|b| b.exclusive) || active.len() >= limit as usize {
        return false;
    }
    active.iter().map(|b| b.memory).sum::<u32>() + next.memory <= 6144
        && active.iter().map(|b| b.cpu).sum::<u32>() + next.cpu <= 3
}
#[cfg(test)]
mod test {
    use super::*;
    #[test]
    fn memory_and_concurrency() {
        assert_eq!(host_slots(16, 10), 1);
        assert_eq!(host_slots(32, 12), 3);
        assert_eq!(host_slots(8, 4), 0);
        let small = Budget::job(1024, false);
        let unknown = Budget::job(0, false);
        assert!(available(&[small, small], small, 3));
        assert!(!available(&[small, small], small, 2));
        assert!(!available(&[small, small, small], small, 3));
        assert!(!available(&[unknown], small, 3));
        assert!(!available(&[small], Budget::job(1, true), 3));
    }
}
