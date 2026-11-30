use std::process::Command;

fn main() {
    if let Err(error) = run() {
        eprintln!("Identity bridge launch failed: {error}");
        std::process::exit(1);
    }
}

fn run() -> std::io::Result<()> {
    let executable = std::env::current_exe()?;
    let directory = executable.parent().ok_or_else(|| std::io::Error::other("missing install directory"))?;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    // Only app-server needs the identity protocol bridge. Ordinary CLI helpers
    // can live as long as Desktop, so avoid a waiting Node process for each.
    let original = std::env::var_os("IDENTITY_PATCHED_CODEX")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("CODEX_IDENTITY_ORIGINAL_CLI"));
    let direct = original.map(std::path::PathBuf::from).filter(|path| {
        path.is_absolute() && path != &executable && !args.iter().any(|arg| arg == "app-server")
    });
    let mut command = if let Some(path) = direct {
        Command::new(path)
    } else {
        let mut node = Command::new(directory.join("node.exe"));
        node.arg(directory.join("runtime-bridge.cjs"));
        node
    };
    command.args(args);
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let status = command.status()?;
    std::process::exit(status.code().unwrap_or(1));
}
