mod computers;
use std::env;

#[cfg(unix)]
#[path = "server.rs"]
mod server;
#[cfg(unix)]
use server::*;

#[tokio::main]
async fn main() -> std::process::ExitCode {
    match command().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}
async fn command() -> std::io::Result<()> {
    #[cfg(windows)]
    if let Some(status) = computers::access::run_gh().await? {
        std::process::exit(status.code().unwrap_or(1));
    }
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.first().is_some_and(|cmd| cmd == "connect") {
        let args = env::args().skip(2).collect::<Vec<_>>();
        return computers::connect(&args).await;
    }
    if args.first().is_some_and(|cmd| cmd == "allow") {
        return computers::allow(&env::args().skip(2).collect::<Vec<_>>());
    }
    if args.first().is_some_and(|cmd| cmd == "credential") {
        return computers::access::print(env::args().nth(2).as_deref()).await;
    }
    if matches!(args.as_slice(), [cmd] if cmd == "version") {
        println!("{}", BUILD);
        return Ok(());
    }
    #[cfg(unix)]
    return server::command(args).await;
    #[cfg(windows)]
    Err(std::io::Error::other(
        "This Windows build runs jobs for a MergeYard server. Use mergeyard connect, allow or version.",
    ))
}

/// Which build this is. The Linux installer keeps each one in a folder of this
/// name.
pub const BUILD: &str = match option_env!("MERGEYARD_BUILD") {
    Some(build) => build,
    None => env!("CARGO_PKG_VERSION"),
};
