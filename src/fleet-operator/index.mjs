// flujo-factory/fleet-operator: one long-running process that owns a cloud-lite fleet (flujo-app/FACTORY#145).
// It starts machines that stopped on their own and reports one that keeps stopping, rolls a new bundle or reasoning
// effort through all machines (m0 last, each proved to run the new settings), grows or parks machines, runs the
// issue intake and writes one status and a feed. FLEET_OPERATOR.md explains it in full.
export { createFleetOperator, FleetOperator, OPERATOR_DEFAULTS, OPERATOR_REQUESTS, requestFleetOperator, readFleetOperatorStatus, readFleetOperatorRequest, validateOperatorRequest, operatorDirectory } from './operator.mjs';
export { controlRequest, ControlRequestError, CONTROL_FIELDS, CONTROL_KINDS } from './control.mjs';
export { runOperatorCli } from './cli.mjs';
export { readFleetView, FLEET_VIEW_SCHEMA, FLEET_COLUMNS } from './view.mjs';
export { createFleetPresentationServer, startFleetPresentationServer, FLEET_PRESENTATION_CAPABILITIES } from './present.mjs';
