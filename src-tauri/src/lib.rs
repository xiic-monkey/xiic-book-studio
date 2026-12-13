pub mod adoption;
pub mod agent_run_service;
pub mod agent_tools;
pub mod ai;
pub mod application;
pub mod canon_alignment;
pub mod chapter_memory;
mod commands;
pub mod context_search;
pub mod continuity_ledger;
pub mod contracts;
pub mod crypto;
pub mod db;
pub mod dev_server;
pub mod error;
pub mod gate;
pub mod genre_skill;
pub mod index_jobs;
pub mod models;
pub mod prompt_templates;
pub mod quality;
pub mod reference;
mod stage_agent;
pub mod story_architecture;
mod story_chronology;
pub mod story_index;
pub mod story_search;
pub mod tool_runtime;
pub mod v2_storage;
pub mod web_search;
pub mod workflow;

use application::ApplicationGateway;
use commands::{
    analyze_artifact_quality, analyze_chapter_gate, apply_action_proposal,
    apply_adoption_proposals, approve_stage, archive_conversation, cancel_agent_run,
    check_artifact_ledger_continuity, clear_chapter_history, confirm_current_plan,
    confirm_story_bible, confirm_story_bible_review, create_chapter, create_chapter_from_plan,
    create_conversation, create_project, delete_ai_provider, delete_artifact, delete_canon_entry,
    delete_chapter, delete_chapter_plan, delete_conversation, delete_project, export_project,
    generate_chapter_split_plan, generate_conversation_title, generate_story_chronology,
    get_active_agent_run, get_agent_run, get_artifact_v2, get_project, get_project_workspace,
    get_provider_capabilities, get_settings, get_story_search_status, import_reference_text,
    list_action_proposals_v2, list_active_conversation_run_ids, list_adoption_proposals,
    list_agent_tools, list_agents, list_ai_providers, list_archived_conversations,
    list_artifact_summaries, list_conversations, list_index_jobs, list_models, list_projects,
    list_reference_materials, list_run_events, list_story_arcs, list_writing_skills,
    prepare_artifact_adoptions, preview_agent_run, rebuild_story_index, rebuild_story_search_index,
    reject_action_proposal, reject_adoption_proposals, remove_reference_material,
    rename_conversation, replace_artifact_span, rerank_story_context, reset_agent_prompt,
    restore_conversation, retry_index_jobs, review_project_continuity, review_story_bible,
    revise_artifact_span_with_ai, save_agent_settings, save_ai_provider, save_ai_settings,
    save_canon_entry, save_chapter_plan, save_foreshadowing, save_writing_skill, search_story,
    search_story_context, search_story_facts, start_agent_run, start_orchestrator_turn,
    start_revision_run, start_story_architect_run, test_ai_connection, update_adoption_proposal,
    update_chapter, update_project, update_reference_material,
};
use db::AppState;
use tauri::{Emitter, Manager};

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let state = AppState::new(app.handle())?;
            let gateway = ApplicationGateway::new(state);
            gateway.start_background_workers();
            let mut run_events = gateway.subscribe_run_events();
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match run_events.recv().await {
                        Ok(event) => {
                            if let Err(error) = app_handle.emit("agent-run-event", &event) {
                                eprintln!("unable to emit Agent run event: {error}");
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            app.manage(gateway);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            create_project,
            delete_project,
            create_chapter,
            create_chapter_from_plan,
            delete_chapter,
            delete_chapter_plan,
            list_projects,
            get_project,
            update_project,
            update_chapter,
            get_settings,
            save_ai_settings,
            list_ai_providers,
            save_ai_provider,
            delete_ai_provider,
            list_agents,
            list_agent_tools,
            save_agent_settings,
            reset_agent_prompt,
            list_writing_skills,
            save_writing_skill,
            save_chapter_plan,
            save_canon_entry,
            delete_canon_entry,
            save_foreshadowing,
            import_reference_text,
            list_reference_materials,
            update_reference_material,
            remove_reference_material,
            prepare_artifact_adoptions,
            list_adoption_proposals,
            update_adoption_proposal,
            apply_adoption_proposals,
            reject_adoption_proposals,
            test_ai_connection,
            list_models,
            rebuild_story_index,
            rebuild_story_search_index,
            retry_index_jobs,
            get_story_search_status,
            confirm_current_plan,
            confirm_story_bible,
            review_story_bible,
            confirm_story_bible_review,
            list_story_arcs,
            approve_stage,
            replace_artifact_span,
            revise_artifact_span_with_ai,
            delete_artifact,
            clear_chapter_history,
            export_project,
            analyze_artifact_quality,
            analyze_chapter_gate,
            generate_chapter_split_plan,
            review_project_continuity,
            check_artifact_ledger_continuity,
            search_story,
            search_story_context,
            search_story_facts,
            rerank_story_context,
            preview_agent_run,
            start_agent_run,
            start_orchestrator_turn,
            generate_conversation_title,
            list_conversations,
            list_archived_conversations,
            archive_conversation,
            restore_conversation,
            list_active_conversation_run_ids,
            create_conversation,
            rename_conversation,
            delete_conversation,
            start_story_architect_run,
            start_revision_run,
            cancel_agent_run,
            get_agent_run,
            list_run_events,
            get_active_agent_run,
            get_project_workspace,
            get_artifact_v2,
            list_artifact_summaries,
            list_index_jobs,
            generate_story_chronology,
            get_provider_capabilities,
            list_action_proposals_v2,
            apply_action_proposal,
            reject_action_proposal,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Xiic Book Studio");
}
