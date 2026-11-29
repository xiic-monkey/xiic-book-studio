use std::path::PathBuf;

use xiic_book_studio_lib::{chapter_memory, db::AppState};

/// 回填章节交接记忆：为“已有审批正文但记忆缺失/过期”的章节重新生成。
/// 用法：cargo run --bin backfill_chapter_memory -- <db_path> <project_id>
fn main() {
    let mut args = std::env::args().skip(1);
    let db_path = PathBuf::from(args.next().unwrap_or_else(|| {
        eprintln!("用法: backfill_chapter_memory <db_path> <project_id>");
        std::process::exit(2);
    }));
    let project_id: i64 = args.next().unwrap_or_else(|| {
        eprintln!("用法: backfill_chapter_memory <db_path> <project_id>");
        std::process::exit(2);
    }).parse().unwrap_or_else(|_| {
        eprintln!("project_id 必须是整数");
        std::process::exit(2);
    });

    let state = AppState::from_path(db_path).expect("打开数据库失败");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("创建 tokio 运行时失败");

    runtime.block_on(async move {
        let chapters = state.list_chapters(project_id).expect("读取章节失败");
        for chapter in chapters {
            let label = format!("第{}章 {}", chapter.chapter_no, chapter.title);
            let Ok(Some(_)) = state.latest_approved_chapter_body(project_id, chapter.id) else {
                println!("{label}: 无已审批正文，跳过");
                continue;
            };
            if chapter_memory::current_memory_for_chapter(&state, project_id, chapter.id)
                .expect("查询记忆失败")
                .is_some()
            {
                println!("{label}: 记忆已是最新，跳过");
                continue;
            }
            match chapter_memory::generate_for_approved_chapter(&state, project_id, chapter.id).await
            {
                Ok(Some(_)) => println!("{label}: 已生成"),
                Ok(None) => println!("{label}: 跳过（无需生成）"),
                Err(error) => eprintln!("{label}: 失败 - {error}"),
            }
        }
    });
}
