//! `pinea` 命令行入口。

use std::process::ExitCode;

use clap::Parser;
use pinea_cli::{run_cli, Cli};

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    run_cli(cli).await
}
