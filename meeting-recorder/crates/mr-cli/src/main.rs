//! START_MODULE_CONTRACT
//!   PURPOSE: Точка входа meeting-recorder-cli.exe.
//!   SCOPE: вызов mr_cli::main_result.
//!   DEPENDS: M-CLI
//!   LINKS: M-CLI
//! END_MODULE_CONTRACT

fn main() -> std::process::ExitCode {
  mr_cli::main_result()
}
