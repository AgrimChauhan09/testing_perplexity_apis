import React, { useState } from "react";
import AeIcon from "../AeIcon";

export default function ProjectDetailsPanel({
  project,
  collapsed = false,
  onToggleCollapse,
  onUpdateProject,
}) {
  const [editingInstructions, setEditingInstructions] = useState(false);
  const [editingDescription, setEditingDescription] = useState(false);
  const [editingSummary, setEditingSummary] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [summaryDraft, setSummaryDraft] = useState("");

  if (!project) return null;

  if (collapsed) {
    return (
      <aside className="ae-project-details-panel ae-panel-collapsed">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="ae-sidebar-toggle-btn"
          title="Expand project details"
          aria-label="Expand project details"
        >
          <span className="ae-toggle-arrow">«</span>
        </button>
      </aside>
    );
  }

  const startEditInstructions = () => {
    setInstructionsDraft(project.instructions || "");
    setEditingInstructions(true);
  };

  const saveInstructions = () => {
    onUpdateProject?.(project.id, { instructions: instructionsDraft.trim() });
    setEditingInstructions(false);
  };

  const startEditDescription = () => {
    setDescriptionDraft(project.description || "");
    setEditingDescription(true);
  };

  const saveDescription = () => {
    onUpdateProject?.(project.id, { description: descriptionDraft.trim() });
    setEditingDescription(false);
  };

  const startEditSummary = () => {
    setSummaryDraft(project.summary || "");
    setEditingSummary(true);
  };

  const saveSummary = () => {
    onUpdateProject?.(project.id, { summary: summaryDraft.trim() });
    setEditingSummary(false);
  };

  return (
    <aside className="ae-project-details-panel">
      <div className="ae-panel-header-row">
        <h3 className="ae-panel-header-title">Project details</h3>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="ae-sidebar-toggle-btn"
          title="Collapse panel"
          aria-label="Collapse panel"
        >
          <span className="ae-toggle-arrow">»</span>
        </button>
      </div>

      <div className="ae-project-details-scroll">
        <section className="ae-project-detail-block">
          <div className="ae-project-detail-head">
            <h4>Description</h4>
            {!editingDescription && (
              <button type="button" className="ae-project-detail-edit-btn" onClick={startEditDescription}>
                Edit
              </button>
            )}
          </div>
          {editingDescription ? (
            <div className="ae-project-detail-edit-area">
              <textarea
                value={descriptionDraft}
                onChange={(e) => setDescriptionDraft(e.target.value)}
                maxLength={1000}
                rows={4}
                placeholder="Describe what this project is for"
              />
              <div className="ae-project-detail-edit-actions">
                <button type="button" className="ae-project-detail-cancel-btn" onClick={() => setEditingDescription(false)}>Cancel</button>
                <button type="button" className="ae-project-detail-save-btn" onClick={saveDescription}>Save</button>
              </div>
            </div>
          ) : (
            <p className="ae-project-detail-text">
              {project.description?.trim() || "No description yet."}
            </p>
          )}
        </section>

        <section className="ae-project-detail-block">
          <div className="ae-project-detail-head">
            <h4>Summary</h4>
            {!editingSummary && (
              <button type="button" className="ae-project-detail-edit-btn" onClick={startEditSummary}>
                Edit
              </button>
            )}
          </div>
          {editingSummary ? (
            <div className="ae-project-detail-edit-area">
              <textarea
                value={summaryDraft}
                onChange={(e) => setSummaryDraft(e.target.value)}
                maxLength={2000}
                rows={4}
                placeholder="Add a short summary for this project"
              />
              <div className="ae-project-detail-edit-actions">
                <button type="button" className="ae-project-detail-cancel-btn" onClick={() => setEditingSummary(false)}>Cancel</button>
                <button type="button" className="ae-project-detail-save-btn" onClick={saveSummary}>Save</button>
              </div>
            </div>
          ) : (
            <p className="ae-project-detail-text">
              {project.summary?.trim() || "No summary yet."}
            </p>
          )}
        </section>

        <section className="ae-project-detail-block">
          <div className="ae-project-detail-head">
            <h4>Context</h4>
          </div>
          <div className="ae-project-context-card">
            <div className="ae-project-detail-head ae-project-detail-head-inline">
              <span className="ae-project-context-label">
                <AeIcon name="cpu" size={14} />
                Instructions
              </span>
              {!editingInstructions && (
                <button type="button" className="ae-project-detail-edit-btn" onClick={startEditInstructions}>
                  Edit
                </button>
              )}
            </div>
            {editingInstructions ? (
              <div className="ae-project-detail-edit-area">
                <textarea
                  value={instructionsDraft}
                  onChange={(e) => setInstructionsDraft(e.target.value)}
                  maxLength={8000}
                  rows={6}
                  placeholder="Custom instructions for searches in this project"
                />
                <div className="ae-project-detail-edit-actions">
                  <button type="button" className="ae-project-detail-cancel-btn" onClick={() => setEditingInstructions(false)}>Cancel</button>
                  <button type="button" className="ae-project-detail-save-btn" onClick={saveInstructions}>Save</button>
                </div>
              </div>
            ) : (
              <p className="ae-project-detail-text">
                {project.instructions?.trim() || "No instructions yet."}
              </p>
            )}
          </div>
        </section>
      </div>
    </aside>
  );
}
