// Imported first by the main entry, so the wait runs before any other module opens the profile.
import { awaitPreviousAppExit } from './updated-app-handoff'

awaitPreviousAppExit()
