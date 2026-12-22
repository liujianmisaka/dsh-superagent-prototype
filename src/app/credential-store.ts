import { CredentialStore as PrivateStore } from '../../packages/shared/credential-store.ts'
import { ProjectError } from './http.ts'

/** Report shared credential storage failures through the project management API. */
export class CredentialStore extends PrivateStore {
  constructor(root: string, service: 'jira' | 'gitlab') {
    super(root,service,ProjectError)
  }
}
