// Release builds are a GUI app: without this Windows allocates a console window
// behind the app. Dev builds keep the console so logs stay visible.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    besides::run()
}
